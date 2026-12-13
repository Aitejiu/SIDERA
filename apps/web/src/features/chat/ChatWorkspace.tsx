import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  Copy,
  Folder,
  FolderTree,
  ListChecks,
  LoaderCircle,
  Minimize2,
  Pause,
  Quote,
  RotateCcw,
  Share2,
  Sparkles,
  Terminal,
  Users,
  X,
  Zap
} from 'lucide-react';

import { ApiError, chatApi, listAllInputs, listAllRecords } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  StudioContextMenu,
  useContextMenuTrigger,
  type StudioContextMenuAnchor,
  type StudioContextMenuItem
} from '../../shared/ui/StudioContextMenu.js';
import {
  ConversationShareMessageBlock,
  ShareConversationModal,
  composeStagedShareOutgoingText,
  getStagedShareDraft,
  parseConversationShareMessage,
  setStagedShareDraft,
  type TaskShareMode
} from '../task-space/index.js';
import {
  extractStagedShareDraftFromMessage,
  formatShareHistoryEntry,
  formatShareMessageForMarkdownExport,
  formatShareSidebarFirstMessage
} from '../task-space/shareEnvelope.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import {
  hasOpenOverlay,
  isTopOverlay,
  pushOverlay,
  removeOverlay
} from '../../shared/ui/overlayStack.js';
import {
  deleteAttachmentBlob,
  getAttachmentBlob,
  putAttachmentBlob
} from './attachmentStorage.js';
import {
  ChatComposer,
  composeQuotedText,
  composeTextWithPastedBlocks
} from './ChatComposer.js';
import { ChatPendingQueueBar } from './ChatPendingQueueBar.js';
import { ChatTodoDock } from './ChatTodoDock.js';
import { ChatHeaderBar } from './ChatHeaderBar.js';
import { PlanApprovalBanner } from './PlanApprovalBanner.js';
import { FileDropOverlay, useFileDropZone } from './FileDropOverlay.js';
import { ChatRightMiniRail } from './ChatRightMiniRail.js';
import {
  ChatWorkspaceDrawer,
  type WorkspaceDrawerTab
} from './ChatWorkspaceDrawer.js';
import { ChatTrajectoryView } from './ChatTrajectoryView.js';
import { ChatMarkdown } from './ChatMarkdown.js';
import { extractTodoSummaryFromRecords } from './todoSummary.js';
import {
  buildWorkspaceFileIndex,
  hasPendingWorkspaceFileCandidate,
  type WorkspaceFileIndex,
  type WorkspaceFileTarget
} from './MarkdownFileLink.js';
import { AssistantSelectionToolbar } from './AssistantSelectionToolbar.js';
import { TimelineMinimap } from './TimelineMinimap.js';
import {
  ThreadFindBar,
  ThreadFindContext,
  highlightFindString
} from './ThreadFindBar.js';
import { useStickToBottom } from './useStickToBottom.js';
import { NEW_CHAT_DRAFT_KEY } from './ChatDraftHero.js';
import {
  mergeRecentWorkspaces,
  readRecentWorkspaces
} from './recentWorkspaces.js';
import {
  TurnChangesCard,
  type TurnDiffReviewRequest
} from './TurnChangesCard.js';
import { PaneResizeHandle } from '../../app/PaneResizeHandle.js';
import {
  RIGHT_PANEL_WIDTH_DEFAULT,
  RIGHT_PANEL_WIDTH_MAX,
  RIGHT_PANEL_WIDTH_MIN,
  RIGHT_PANEL_WIDTH_WIDE
} from '../../app/workbenchLayoutPrefs.js';
import {
  collectWorkspaceMentionTree,
  mergeWorkspaceMentionCandidates,
  type WorkspaceMentionCandidate
} from './atMentions.js';
import {
  appendWorkspacePathToDraft,
  parseFormattedSkillMessage
} from './slashCommands.js';
import { useVerifiedMountedSkills } from './useVerifiedMountedSkills.js';
import { TurnActivityTimeline } from './TurnActivityTimeline.js';
import { TurnSnapshotPanel } from './TurnSnapshotPanel.js';
import { ChatCopyButton } from './ChatMarkdown.js';
import type {
  ExecutionTrace,
  TraceItem,
  TracePreview,
  TraceTool,
  TraceUsage
} from './trace.js';
import { applyExecutionSnapshot } from './trace.js';
import { ChatSettingsDialog } from './ChatSettingsDialog.js';
import { ChatRolePicker, roleSwitchEligibility } from './ChatRolePicker.js';
import {
  chatDraftAvailability,
  clearChatDraft,
  draftIsSubmittedSnapshot,
  ensureChatDraftEditId,
  isChatDraftEdited,
  isChatDraftPersisted,
  loadChatDraft,
  parseDirectoryCommandInput,
  parseLocalCommandInput,
  persistChatDraft,
  restoreChatDraft,
  saveNewChatDraftMeta,
  subscribeChatDraft,
  updateChatDraft,
  type ChatDraftAttachment,
  type ChatPastedTextBlock
} from './draft.js';
import {
  getPendingSubmission,
  markPendingSubmissionUnknown,
  refreshPendingSubmission,
  setPendingSubmission,
  settlePendingSubmission,
  subscribePendingSubmissions,
  type PendingSubmission
} from './pendingSubmissions.js';
import {
  clearPriorityControl,
  getPriorityControl,
  markPriorityControlRecoverable,
  setPriorityControl,
  subscribePriorityControl,
  updatePriorityControl,
  type PriorityControlIntent,
  type PriorityControlPhase
} from './priorityControl.js';
import {
  activeContextUsageFromRecords,
  approvalRecordFor,
  approvalStatusFor,
  buildChatTimeline,
  modelReadExecutionIds,
  findRoleSwitchRecord,
  isSessionLostHandoffReason,
  localCommandEntries,
  mergeRecords,
  parseShellCommandInput,
  placeCompactedEntries,
  placeContextBoundaries,
  placeDirectoryChanged,
  placeLocalCommands,
  placeRuntimeHandoffs,
  placeShellCommands,
  type ChatTurn,
  type CompactedEntry,
  type ContextBoundaryEntry,
  type DirectoryChangedEntry,
  type LocalCommandEntry,
  type RuntimeHandoffInfo,
  type ShellCommandEntry
} from './chatRecords.js';
import {
  hasLaterSuccessfulDirectoryChange,
  resolveLiveWorkspaceDirectoryChanged
} from './directoryChange.js';
import {
  isPermissionModeSelectable,
  resolveSupportedPermissionModes
} from './PermissionModeMenu.js';
import {
  clearApprovalReplyIntent,
  getApprovalReplyIntent,
  getApprovalReplyIntents,
  getApprovalReplyIntentVersion,
  isDefiniteApprovalRefusal,
  matchesApprovalReplyReceipt,
  setApprovalReplyIntent,
  subscribeApprovalReplyIntents,
  updateApprovalReplyIntent,
  type ApprovalReplyIntent
} from './approvalReplyIntent.js';
import {
  beginLocalCommandResubmit,
  clearLocalCommandIntent,
  findLocalCommandRecord,
  getLocalCommandIntent,
  isDefiniteLocalCommandRefusal,
  markLocalCommandIntentUnknown,
  matchesLocalCommandReceipt,
  setLocalCommandIntent,
  subscribeLocalCommandIntents,
  type LocalCommandIntent
} from './localCommandIntent.js';
import {
  clearRoleSwitchIntent,
  getRoleSwitchIntent,
  setRoleSwitchIntent,
  subscribeRoleSwitchIntents,
  updateRoleSwitchIntent,
  type RoleSwitchIntent
} from './roleSwitchIntent.js';
import {
  boundaryForIntent,
  canSettleContextBoundary,
  contextBoundarySettlement,
  contextRestartReasonLabel,
  contextRestartResumeBlock,
  findContextRestartCandidate,
  validateContextRestartReceipt,
  type ContextRestartPlan,
  type ContextRestartUnavailableReason
} from './contextRestart.js';
import {
  clearContextRestartIntent,
  getContextRestartIntent,
  setContextRestartIntent,
  subscribeContextRestartIntents,
  updateContextRestartIntent,
  type ContextRestartIntent
} from './contextRestartIntent.js';
import { useChatData } from './useChatData.js';
import { loadChatReadState } from './unreadState.js';
import type {
  ChatContextRestartReceipt,
  ChatDirectorySuggestion,
  ChatInput,
  ChatInterruptAndSendReceipt,
  ChatLocalCommandReceipt,
  ChatProjectContext,
  ChatRecord,
  ChatProjectRef,
  ChatRoleSwitchReceipt,
  ChatSummary,
  ChatWorkspaceSummary,
  ChatWorkspaceTreeEntry,
  ExecutionPermissionMode,
  ExecutionSnapshot,
  ModelSelection,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  ThinkingSelection
} from './types.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { describeRuntimeImageCapability, runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import { WorkspaceTerminalDrawerSlot } from '../workspace-terminal/index.js';

const EMPTY_MENTION_TREE_MAP: ReadonlyMap<string, readonly ChatWorkspaceTreeEntry[]> = new Map();

function isRetryableAttachment(
  attachment: ChatDraftAttachment | undefined
): attachment is ChatDraftAttachment {
  return (
    attachment !== undefined &&
    (attachment.status === 'unknown' || attachment.status === 'local-error')
  );
}

const INPUT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'preparing',
  'accepted',
  'waiting',
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'unknown',
  'withdrawn',
  'rejected'
]);

const SETTLED_INPUT_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'withdrawn',
  'rejected',
  'failed',
  'interrupted'
]);

function priorityNoticeSuperseded(
  records: readonly ChatRecord[],
  inputId: string,
  operationId: string
): boolean {
  let latestSelectionSequence = -1;
  let latestSelectionOperation: string | undefined;
  let latestCancellationSequence = -1;
  for (const record of records) {
    if (record.kind === 'input.priority' && record.data.inputId === inputId) {
      if (record.sequence >= latestSelectionSequence) {
        latestSelectionSequence = record.sequence;
        latestSelectionOperation =
          typeof record.data.operationId === 'string'
            ? record.data.operationId
            : undefined;
      }
      continue;
    }
    if (record.kind !== 'queue.priority_cancelled') continue;
    const ids = [
      ...(typeof record.data.inputId === 'string' ? [record.data.inputId] : []),
      ...(Array.isArray(record.data.inputIds)
        ? record.data.inputIds.filter(
            (value): value is string => typeof value === 'string'
          )
        : [])
    ];
    if (
      record.data.operationId === operationId ||
      ids.includes(inputId)
    ) {
      latestCancellationSequence = Math.max(
        latestCancellationSequence,
        record.sequence
      );
    }
  }
  if (latestSelectionSequence < 0) return latestCancellationSequence >= 0;
  if (
    latestSelectionOperation !== undefined &&
    latestSelectionOperation !== operationId
  ) {
    return true;
  }
  return latestCancellationSequence > latestSelectionSequence;
}

function hasUnresolvedDirectoryBefore(
  turns: readonly ChatTurn[],
  input: ChatInput
): boolean {
  return turns.some(
    (turn) =>
      turn.input.kind === 'directory_command' &&
      turn.input.queueOrder < input.queueOrder &&
      !SETTLED_INPUT_STATUSES.has(turn.input.status)
  );
}

function priorityIntentMessage(phase: PriorityControlPhase): string {
  switch (phase) {
    case 'submitting':
      return '中断并发送：正在提交原消息，停止请求尚未发送。';
    case 'submit_unknown':
      return '中断并发送：原消息提交结果未确认；核对原提交后需显式继续。';
    case 'admitted':
      return '中断并发送：原消息已受理，停止请求尚未发送。';
    case 'control_pending':
      return '中断并发送：停止请求正在处理，请等待真实回执。';
    case 'control_unknown':
      return '中断并发送结果未确认；原操作已保留，需显式继续，不会自动重试。';
  }
}

function priorityReceiptMessage(receipt: ChatInterruptAndSendReceipt): string {
  if (receipt.stop.status === 'failed') {
    return '中断请求失败；优先消息未提升，队列保持原状。';
  }
  if (receipt.stop.status === 'unknown') {
    return '中断结果未确认；队列保持暂停，可按原操作显式继续核对。';
  }
  switch (receipt.priority) {
    case 'waiting_directory':
      return '中断请求已受理；优先消息等待前置目录命令。';
    case 'selected':
      return '中断请求已受理；优先消息已选中，等待当前轮真实终止。';
    case 'consumed':
      return '优先消息已按原队列进入处理；结果以聊天回读为准。';
    case 'cancelled':
      return '中断请求已受理，但优先消息已取消；队列保持原状。';
  }
}

function priorityConflictMessage(reasonCode: string | undefined): string {
  return reasonCode === 'interrupt_target_changed'
    ? '当前轮已变化，原请求没有发送，也不会改投到后继轮。'
    : reasonCode === undefined
      ? '请求未被接受。'
      : reasonLabel(reasonCode) ?? '请求未被接受。';
}

const DEFINITIVE_PRIORITY_REFUSALS: ReadonlySet<string> = new Set([
  'interrupt_target_changed',
  'chat_not_running',
  'input_not_found',
  'directory_command_not_prioritizable',
  'input_not_editable',
  'priority_in_progress',
  'stop_in_progress',
  'queue_paused',
  'operation_conflict',
  'chat_archived',
  'chat_not_found',
  'invalid_request'
]);

function isDefinitivePriorityRefusal(error: ApiError): boolean {
  return (
    error.status >= 400 &&
    error.status < 500 &&
    error.reasonCode !== '' &&
    !error.reasonCode.startsWith('http_') &&
    DEFINITIVE_PRIORITY_REFUSALS.has(error.reasonCode)
  );
}

function priorityReceiptMatches(
  receipt: ChatInterruptAndSendReceipt,
  chatId: string,
  inputId: string,
  operationId: string
): boolean {
  return (
    receipt !== null &&
    typeof receipt === 'object' &&
    receipt.operationId === operationId &&
    receipt.chatId === chatId &&
    receipt.inputId === inputId &&
    receipt.input?.inputId === inputId &&
    receipt.input?.chatId === chatId &&
    receipt.stop?.operationId === operationId &&
    receipt.stop?.chatId === chatId &&
    ['accepted', 'stopped', 'failed', 'unknown'].includes(receipt.stop?.status) &&
    ['selected', 'waiting_directory', 'consumed', 'cancelled'].includes(receipt.priority)
  );
}

const WORKSPACE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isWorkspaceUuid(value: string): boolean {
  return WORKSPACE_UUID_RE.test(value);
}

function headerGitBranchLabel(git: NonNullable<ChatWorkspaceSummary['git']>): string {
  if (git.branch !== null) return git.branch;
  if (git.detached) {
    return git.headShortSha ? `HEAD@${git.headShortSha}` : 'Detached HEAD';
  }
  return '初始分支';
}

function directoryBaseName(directory: string | undefined): string {
  if (!directory) return '';
  const parts = directory.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? directory;
}

interface ChatWorkspaceProps {
  readonly chat: ChatSummary;
  readonly role: RoleSummary | undefined;
  readonly roles?: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly resources?: readonly ResourceSummary[];
  readonly tabsSlot?: ReactNode;
  readonly onFirstUserMessage?: (chatId: string, text: string) => void;
  readonly onWorkspaceSummary?: (chatId: string, summary: ChatWorkspaceSummary) => void;
  readonly mobileMenuButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly onOpenMobileSidebar?: () => void;
  readonly rightPanelWidth?: number;
  readonly rightPanelMaxWidth?: number;
  readonly onRightPanelWidthChange?: (next: number) => void;
  readonly onRightPanelWidthReset?: () => void;
  readonly onRightDrawerDockedChange?: (docked: boolean) => void;
  readonly onChatChanged: (chat: ChatSummary) => void;
  readonly onUpdateChatMetadata?: (
    chatId: string,
    patch: {
      readonly title?: string;
      readonly topic?: string | null;
      readonly subtopic?: string | null;
    }
  ) => Promise<ChatSummary | undefined> | void;
  readonly onSummarizeChatTitle?: (chatId: string) => Promise<ChatSummary | undefined> | void;
  readonly onArchive: (chat: ChatSummary) => Promise<void>;
  readonly onStartNewChat?: () => void;
  readonly onStartNewChatInDirectory?: (
    directory: string,
    roleId?: string,
    options?: { readonly topic?: string; readonly subtopic?: string }
  ) => void;
  readonly onOpenRoleSettings?: (roleId: string) => void;
  readonly chats?: readonly ChatSummary[];
  readonly workspaceByChatId?: Readonly<Record<string, ChatWorkspaceSummary>>;
  readonly onOpenChat?: (chatId: string) => void;
  readonly leftSidebarOpen?: boolean;
  readonly onToggleLeftSidebar?: () => void;
}

const SETTINGS_RECOVERY_PAUSE_REASONS: ReadonlySet<string> = new Set([
  'runnable_missing',
  'chat_not_runnable',
  'route_mismatch',
  'runtime_closed',
  'runtime_preparation_denied',
  'auth_required',
  'auth_failed',
  'credential_missing',
  'runtime_unavailable',
  'model_unavailable',
  'execution_unknown',
  'reconcile_native_unavailable'
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolvedModelLabel(
  chat: ChatSummary,
  role: RoleSummary | undefined,
  configs: readonly RuntimeConfigSummary[]
): string {
  const inherited = configs.find(
    (item) => item.runtimeConfigId === role?.runtimeConfigId
  );
  const model = chat.settings.model ?? role?.model ?? inherited?.model;
  return model
    ? `${model.providerId} / ${model.modelId}${model.variant ? ` · ${model.variant}` : ''}`
    : '模型未核验';
}

function modelSummaryLabel(
  chat: ChatSummary,
  role: RoleSummary | undefined,
  configs: readonly RuntimeConfigSummary[]
): string {
  const inherited = configs.find(
    (item) => item.runtimeConfigId === role?.runtimeConfigId
  );
  const model = chat.settings.model ?? role?.model ?? inherited?.model;
  const thinking = chat.settings.thinking ?? role?.thinking ?? inherited?.thinking;
  if (model === undefined) return '模型未核验';
  const parts = [model.modelId];
  if (thinking?.variant !== undefined) {
    if (model.variant !== undefined && model.variant !== thinking.variant) {
      parts.push(model.variant);
    }
    parts.push(thinking.variant);
  } else if (model.variant !== undefined) {
    parts.push(model.variant);
  }
  return parts.join(' · ');
}

export function welcomeModelLabel(
  chat: ChatSummary,
  role: RoleSummary | undefined,
  configs: readonly RuntimeConfigSummary[]
): string {
  const inherited = configs.find(
    (item) => item.runtimeConfigId === role?.runtimeConfigId
  );
  const model = chat.settings.model ?? role?.model ?? inherited?.model;
  return model?.modelId ?? '模型未核验';
}

function thinkingLabel(
  chat: ChatSummary,
  role: RoleSummary | undefined,
  configs: readonly RuntimeConfigSummary[]
): string {
  const inherited = configs.find(
    (item) => item.runtimeConfigId === role?.runtimeConfigId
  );
  const thinking = chat.settings.thinking ?? role?.thinking ?? inherited?.thinking;
  return thinking?.variant ? `思考 ${thinking.variant}` : '思考未核验';
}

function statusLabelFor(status: ChatInput['status']): string {
  switch (status) {
    case 'pending':
      return '排队中';
    case 'preparing':
      return '准备中';
    case 'accepted':
      return '已受理';
    case 'waiting':
      return '等待原生执行';
    case 'running':
      return '生成中';
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '失败';
    case 'interrupted':
      return '已停止';
    case 'unknown':
      return '结果未确认';
    case 'withdrawn':
      return '已撤回';
    case 'rejected':
      return '未受理';
    default:
      return status;
  }
}

function statusLabel(input: ChatInput): string {
  return statusLabelFor(input.status);
}

function directoryStatusLabelFor(status: ChatInput['status']): string {
  switch (status) {
    case 'pending':
      return '目录切换排队中';
    case 'preparing':
      return '正在切换目录';
    case 'succeeded':
      return '目录已切换';
    case 'rejected':
      return '目录未切换';
    case 'unknown':
      return '目录切换结果未确认';
    case 'withdrawn':
      return '目录命令已撤回';
    case 'interrupted':
      return '目录切换已停止';
    case 'failed':
      return '目录切换未完成';
    default:
      return '目录命令';
  }
}

function directoryStatusLabel(input: ChatInput): string {
  return directoryStatusLabelFor(input.status);
}

function directoryCommandDisplayPath(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/cd')) return null;
  let path = trimmed.slice(3).trim();
  if (path.length >= 2) {
    const first = path[0];
    const last = path.at(-1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      path = path.slice(1, -1);
    }
  }
  return path === '' ? null : path;
}

function executionStateLabel(state: string): string {
  switch (state) {
    case 'preparing':
      return '准备中';
    case 'waiting':
      return '等待原生执行';
    case 'running':
      return '生成中';
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '失败';
    case 'interrupted':
      return '已停止';
    case 'unknown':
      return '结果未确认';
    default:
      return state;
  }
}

function localCommandRefusalMessage(reasonCode: string): string {
  switch (reasonCode) {
    case 'local_command_invalid':
      return '本机命令格式无效';
    case 'local_command_unknown':
      return '不是可用的本机命令';
    case 'operation_conflict':
      return '原命令 ID 已绑定其他操作';
    case 'chat_archived':
      return '聊天已归档，不能发起新的本机命令';
    case 'chat_closed':
      return '聊天服务已关闭';
    case 'chat_not_found':
      return '未找到这个聊天';
    case 'invalid_request':
      return '本机命令请求无效';
    case 'local_command_response_invalid':
      return '本机命令回执不完整';
    default:
      return reasonLabel(reasonCode) ?? '请求被拒绝';
  }
}

export function reasonLabel(reason: string | undefined): string | null {
  if (!reason) return null;
  const map: Record<string, string> = {
    event_stream_failed: '首次流式连接中断',
    runtime_closed: '运行时已关闭',
    completed: '已完成',
    native_succeeded: '原生执行完成',
    native_interrupted: '当前轮已中断',
    reconciled_message_terminal: '已通过核对补全',
    runnable_missing: '角色不可运行',
    chat_not_runnable: '聊天当前不可运行',
    feature_unavailable: '该能力尚未开放',
    target_not_started: '停止发生在模型启动前',
    input_not_admitted: '输入未获原生受理',
    route_mismatch: '实际模型或路由与请求不一致',
    execution_unknown: '执行结果未确认',
    reconcile_native_unavailable: '当前无法读取原生执行',
    reconcile_read_failed: '读取原执行失败',
    native_input_unverified: '原生输入尚未确认',
    approval_reply_unknown: '审批结果未确认',
    approval_reply_conflict: '审批决定与原操作冲突',
    approval_not_current: '审批目标已不是当前轮',
    approval_not_found: '审批请求已不在待答状态',
    approval_ownership_changed: '审批所有权已变化',
    chat_archived: '聊天已归档，不能审批',
    invalid_request: '审批请求格式无效',
    revision_conflict: '聊天已变化，请重新加载后再试',
    input_not_found: '未找到原输入',
    local_owner_required: '仅本机所有者可审批',
    runtime_preparation_denied: '运行时未授权此操作',
    input_in_flight: '原提交仍在读取项目文件',
    project_not_authorized: '此聊天未获项目读取授权',
    project_ref_invalid: '项目引用格式不正确',
    project_ref_unavailable: '项目文件不可读取',
    project_ref_too_large: '项目文件超过大小上限',
    project_ref_total_too_large: '所选项目文本超过总容量',
    project_ref_line_out_of_range: '所选行号超出文件范围',
    project_ref_binary: '项目文件不是 UTF-8 文本',
    project_ref_changed: '项目文件在读取时发生变化',
    attachment_image_unsupported: '当前运行时或所选模型不支持图片输入',
    attachment_unsupported: '附件类型或内容不受支持',
    attachment_unavailable: '附件内容不可读取',
    attachment_conflict: '原 uploadId 已用于不同内容',
    prompt_too_large: '正文加所选项目文本超过模型输入上限',
    user_stop: '用户停止',
    interrupt_and_send: '中断并发送',
    oar_resume_cwd_unsupported:
      '当前运行时不支持在已开始的对话中切换工作目录，请在该目录新建对话',
    oar_session_open_failed: '启动底层运行时会话失败，请检查运行时状态后重试',
    oar_session_prompt_failed: '底层运行时会话提交失败，请检查运行时状态后重试',
    oar_session_invalid_response: '底层运行时会话返回无效响应，请检查运行时版本',
    oar_session_closed: '底层运行时会话已关闭，请重新打开会话',
    oar_session_runtime_mismatch: '底层运行时与会话绑定不一致，请重新选择运行时',
    oar_runtime_failure: '底层运行时执行失败，请检查运行时状态后重试',
    oar_session_unavailable: '底层运行时会话不可用，请重新打开会话',
    oar_session_unsupported: '当前运行时不支持该会话操作',
    move_directory_unchanged: '目标目录与当前目录相同',
    session_move_unverified: '目录切换结果未确认，请先核对当前会话状态',
    runtime_not_registered: '所选运行时未登记或已失效',
    execution_unsupported: '当前运行时暂不可执行该操作',
    interrupted: '已按你的操作中断当前轮',
    stopped: '已按你的操作中断当前轮',
    aborted: '已按你的操作中断当前轮',
    priority_interrupt: '已按你的操作中断当前轮',
    cancelled: '已按你的操作中断当前轮',
    interrupt_target_changed: '当前轮已变化，原请求未发送',
    stop_in_progress: '已有停止操作在处理',
    priority_in_progress: '已有优先发送操作在处理',
    operation_conflict: '原操作标识与当前控制冲突',
    manual_resume: '用户继续队列',
    session_resume_not_found: '原会话已不可恢复',
    input_withdrawn: '输入已撤回',
    directory_refused: '目录命令未成功',
    execution_interrupted: '当前轮已中断',
    execution_terminal: '当前轮已结束',
    target_start_busy: '目标启动忙碌',
    target_unknown: '目标启动结果未确认',
    target_missing: '目标已不存在',
    stop_failed: '停止请求失败',
    priority_control_missing: '优先控制记录缺失',
    directory_command_missing_path: '请填写一个目录路径',
    directory_command_invalid: '目录命令格式不正确',
    directory_command_unavailable: '目标目录不可用',
    directory_not_authorized: '目标目录不在已授权范围内',
    directory_session_missing: '原会话关联缺失，不能切换目录',
    session_move_rejected: '运行时拒绝了目录切换',
    session_move_unsupported: '所选运行时不支持目录切换',
    session_move_unconfirmed: '等待核对原目录切换',
    permission_mode_unsupported: '当前运行时不支持所选权限模式',
    compaction_unsupported: '当前运行时不支持手动压缩上下文',
    compaction_in_progress: '上下文正在压缩，请稍后再试',
    compaction_unconfirmed: '上下文压缩结果未确认，历史记录已完整保留',
    compaction_timeout: '上下文压缩超时，请确认原生会话状态后再试',
    compaction_rejected: '运行时拒绝了本次压缩请求',
    compaction_failed: '上下文压缩执行失败',
    builder_readonly_compaction_disallowed: '只读规划模式下暂不支持压缩会话',
    session_scope_mismatch: '原生会话作用域不一致，无法执行该操作',
    session_directory_mismatch: '原生会话工作目录不一致',
    session_runtime_mismatch: '原生会话绑定运行时已发生变化'
  };
  return map[reason] ?? '执行未完成（原因未分类）';
}

function contextRestartCandidateMessage(
  reason: ContextRestartUnavailableReason
): string {
  switch (reason) {
    case 'loading':
      return '聊天数据尚未完整读取，暂时不能确认重开条件。';
    case 'read_error':
      return '读取聊天失败，暂时不能确认重开条件。';
    case 'archived':
      return '归档聊天不能重新开始上下文。';
    case 'not_paused':
      return '队列未暂停，当前上下文仍可用。';
    case 'current_work':
      return '当前仍有未完成的执行或输入。';
    case 'no_native_session':
      return '没有可替换的旧上下文。';
    case 'missing_directory':
      return '当前目录未公开，无法在此处重开；可新建独立聊天。';
    case 'non_terminal_input':
      return '队列中仍有未完成输入，暂不能重开。';
    case 'priority_control':
      return '仍有优先发送控制未完成，暂不能重开。';
    case 'not_latest_message':
      return '最新输入不是普通消息。';
    case 'not_exact_missing':
      return '最新输入不是精确的原会话不可恢复拒绝。';
    case 'missing_operation':
      return '原失败缺少 operation 身份。';
    case 'missing_attribution':
      return '原失败的角色/安装归属不完整。';
    case 'attribution_mismatch':
      return '原失败的角色/安装归属与当前聊天不一致。';
    case 'existing_boundary':
      return '该失败已经有上下文分界。';
  }
}

function contextRestartResumeBlockMessage(
  reason: 'pending_intent' | 'restart_required' | 'awaiting_new_message' | 'directory_first'
): string {
  switch (reason) {
    case 'pending_intent':
      return '重开待核对；先核对或重放原操作。';
    case 'restart_required':
      return '原会话已不可恢复；请先重新开始上下文。';
    case 'awaiting_new_message':
      return '请先发送一条新消息，再继续队列。';
    case 'directory_first':
      return '目录命令在最前；请先处理或撤回该命令。';
  }
}

function contextRestartApiMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const label = contextRestartReasonLabel(error.reasonCode);
    return label
      ? `重新开始上下文失败：${label}。`
      : `重新开始上下文失败：${error.message}`;
  }
  return `重新开始上下文失败：${errorMessage(error)}`;
}

function isDefiniteContextRestartRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const definite: Readonly<Record<string, number>> = {
    invalid_request: 400,
    chat_not_found: 404,
    role_not_found: 404,
    chat_archived: 409,
    revision_conflict: 409,
    context_evidence_stale: 409,
    context_still_bound: 409,
    native_session_missing: 409,
    context_busy: 409,
    queue_not_empty: 409,
    control_pending: 409,
    context_unavailable_unproven: 409,
    runtime_incompatible: 409,
    role_not_runnable: 409,
    role_archived: 409,
    operation_conflict: 409
  };
  return definite[error.reasonCode] === error.status;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function sameProjectRefs(
  left: readonly ChatProjectRef[],
  right: readonly ChatProjectRef[]
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (ref, index) =>
        ref.relativePath === right[index]?.relativePath &&
        ref.lineStart === right[index]?.lineStart &&
        ref.lineEnd === right[index]?.lineEnd
    )
  );
}

function ContextBoundaryCard({ entry }: { readonly entry: ContextBoundaryEntry }) {
  return (
    <section
      className="context-boundary"
      aria-label="上下文分界"
      data-context-boundary={entry.sequence}
    >
      <header className="context-boundary__header">
        <span>上下文已重新开始</span>
        <time dateTime={entry.createdAt}>{formatTime(entry.createdAt)}</time>
      </header>
      <p>旧消息、附件和记录保留；发送新消息并显式继续队列后才会创建新上下文。</p>
      <small>原因：原会话已不可恢复 · 重开时队列保持暂停</small>
    </section>
  );
}

const COMPACT_TOKEN_FORMATTER = new Intl.NumberFormat('en-US');

function CompactedDivider({ entry }: { readonly entry: CompactedEntry }) {
  const usageLabel =
    entry.contextUsage?.contextTokens !== undefined &&
    entry.contextUsage?.contextWindow !== undefined
      ? `上下文 ${COMPACT_TOKEN_FORMATTER.format(entry.contextUsage.contextTokens)} / ${COMPACT_TOKEN_FORMATTER.format(entry.contextUsage.contextWindow)} tokens`
      : entry.contextUsage?.contextTokens !== undefined
        ? `压缩后 ${COMPACT_TOKEN_FORMATTER.format(entry.contextUsage.contextTokens)} tokens`
        : null;
  return (
    <div
      className="chat-compacted-divider"
      role="status"
      aria-label="上下文已压缩"
      data-compacted-op={entry.operationId}
    >
      <span className="chat-compacted-divider__line" aria-hidden="true" />
      <span className="chat-compacted-divider__pill">
        <Minimize2 size={12} aria-hidden="true" />
        <span>已压缩上下文</span>
        {usageLabel ? <span className="tabular-nums">· {usageLabel}</span> : null}
        <time dateTime={entry.createdAt}>{formatTime(entry.createdAt)}</time>
      </span>
      <span className="chat-compacted-divider__line" aria-hidden="true" />
    </div>
  );
}

function RuntimeHandoffDivider({
  entry,
  runtimes
}: {
  readonly entry: RuntimeHandoffInfo;
  readonly runtimes: readonly RuntimeInstallation[];
}) {
  const target =
    entry.toRuntimeId === undefined
      ? undefined
      : runtimes.find((runtime) => runtime.runtimeId === entry.toRuntimeId);
  const label =
    entry.reason === 'directory_switched'
      ? '已切换工作区目录并延续对话上下文'
      : isSessionLostHandoffReason(entry.reason)
        ? '原 CLI 会话缓存已过期，已从工作台历史自动恢复上下文'
        : `已切换至 ${
        target === undefined
          ? '新的运行环境'
          : runtimeDisplayName(target.kind, target.brand)
      } · 已自动衔接前序对话`;
  return (
    <div className="chat-runtime-handoff" role="separator" aria-label={label}>
      <span>{label}</span>
    </div>
  );
}


function LocalCommandCard({ entry }: { readonly entry: LocalCommandEntry }) {
  const name = entry.command === 'help' ? '/help' : '/status';
  return (
    <article className="local-command" aria-label={`本机命令 ${name}`}>
      <header className="local-command__header">
        <Terminal size={13} aria-hidden="true" />
        <span>本机命令 · {name}</span>
        {entry.command === 'status' ? (
          <span className="local-command__snapshot">记录时快照</span>
        ) : null}
        <time dateTime={entry.createdAt}>{formatTime(entry.createdAt)}</time>
      </header>
      {entry.command === 'help' ? (
        <dl className="local-command__facts">
          {entry.commands.map((command) => (
            <div key={command.name}>
              <dt>
                <code>{command.name}</code>
              </dt>
              <dd>
                <code>{command.usage}</code>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <dl className="local-command__facts">
          <div>
            <dt>目录</dt>
            <dd>{entry.directory ?? '未设置'}</dd>
          </div>
          <div>
            <dt>队列</dt>
            <dd>{entry.queuePaused ? '已暂停' : '未暂停'}</dd>
          </div>
          <div>
            <dt>排队</dt>
            <dd>{entry.pendingCount} 条</dd>
          </div>
          <div>
            <dt>当前</dt>
            <dd>
              {entry.current === null
                ? '无'
                : `${
                    entry.current.kind === 'directory_command' ? '目录命令' : '消息'
                  } · ${
                    entry.current.kind === 'directory_command'
                      ? directoryStatusLabelFor(entry.current.status)
                      : statusLabelFor(entry.current.status)
                  }`}
            </dd>
          </div>
          {entry.current?.executionState ? (
            <div>
              <dt>执行</dt>
              <dd>{executionStateLabel(entry.current.executionState)}</dd>
            </div>
          ) : null}
          <div>
            <dt>原生会话</dt>
            <dd>{entry.nativeSession === 'recorded' ? '已记录' : '无'}</dd>
          </div>
          <div>
            <dt>模型覆盖</dt>
            <dd>{entry.modelOverride ? '有' : '无'}</dd>
          </div>
          <div>
            <dt>思考覆盖</dt>
            <dd>{entry.thinkingOverride ? '有' : '无'}</dd>
          </div>
        </dl>
      )}
    </article>
  );
}


function DirectoryChangedDivider({
  entry
}: {
  readonly entry: DirectoryChangedEntry;
}) {
  const name = entry.toDirectory.split(/[/\\]+/).filter(Boolean).at(-1) ?? entry.toDirectory;
  return (
    <div
      className="chat-directory-divider"
      role="separator"
      title={entry.toDirectory}
    >
      <Folder size={12} aria-hidden="true" />
      <span>工作区已切换至 {name}</span>
    </div>
  );
}

function ShellCommandCard({ entry }: { readonly entry: ShellCommandEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const output = [entry.stdout, entry.stderr]
    .filter((part) => part !== '')
    .join('\n')
    .replace(/\r?\n$/, '');
  const lines = output === '' ? [] : output.split(/\r?\n/);
  const collapsible = lines.length > 14;
  const shown = collapsible && !expanded ? lines.slice(0, 14).join('\n') : output;
  const status =
    entry.timedOut
      ? { label: '已超时', tone: 'timeout' }
      : entry.exitCode === 0
        ? { label: '退出码 0', tone: 'ok' }
        : { label: `退出码 ${entry.exitCode ?? '未知'}`, tone: 'error' };
  const copyOutput = async () => {
    try {
      await navigator.clipboard.writeText(output);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('error');
    } finally {
      window.setTimeout(() => setCopyStatus('idle'), 1600);
    }
  };
  return (
    <article className="shell-command" aria-label={`本机命令 ! ${entry.command}`}>
      <header className="shell-command__header">
        <Terminal size={13} aria-hidden="true" />
        <code className="shell-command__prompt">$ {entry.command}</code>
        <span
          className={`shell-command__status shell-command__status--${status.tone}`}
        >
          {status.label}
        </span>
        {entry.truncated ? (
          <span className="shell-command__truncated">输出已截断</span>
        ) : null}
        <span className="shell-command__duration tabular-nums">{entry.durationMs} ms</span>
        <time className="tabular-nums" dateTime={entry.createdAt}>
          {formatTime(entry.createdAt)}
        </time>
        <button
          type="button"
          className="shell-command__copy"
          aria-label={copyStatus === 'copied' ? '已复制输出' : '复制输出'}
          title={copyStatus === 'copied' ? '已复制输出' : '复制输出'}
          onClick={copyOutput}
        >
          {copyStatus === 'copied' ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <Copy size={12} aria-hidden="true" />
          )}
        </button>
      </header>
      <pre className="shell-command__output">
        {shown === '' ? '（无输出）' : shown}
        {collapsible && !expanded ? '\n…' : ''}
      </pre>
      {collapsible ? (
        <button
          type="button"
          className="shell-command__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起输出' : `展开全部（${lines.length} 行）`}
        </button>
      ) : null}
    </article>
  );
}

const TRACE_BATCH = 24;

function tracePreviewLabel(state: TracePreview['state']): string {
  switch (state) {
    case 'available':
      return '可用';
    case 'truncated':
      return '已截断';
    case 'omitted':
      return '已省略';
    case 'redacted':
      return '已脱敏';
    default:
      return '未提供';
  }
}

function traceToolStatusLabel(status: TraceTool['status']): string {
  switch (status) {
    case 'pending':
      return '待处理';
    case 'in_progress':
      return '进行中';
    case 'completed':
      return '完成';
    case 'failed':
      return '失败';
    default:
      return '状态未知';
  }
}

function TraceCopyButton({ source, label }: { readonly source: string; readonly label: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(source);
      setStatus('copied');
    } catch {
      setStatus('error');
    }
  };
  return (
    <span className="trace-copy">
      <button
        type="button"
        className="trace-copy__button"
        aria-label={status === 'copied' ? `已复制${label}` : `复制${label}`}
        title={status === 'copied' ? `已复制${label}` : `复制${label}`}
        onClick={() => void copy()}
      >
        {status === 'copied' ? '已复制' : '复制'}
      </button>
      {status === 'error' ? <span role="alert">复制失败</span> : null}
    </span>
  );
}

function TracePreviewView({
  preview,
  label
}: {
  readonly preview: TracePreview;
  readonly label: string;
}) {
  return (
    <div className="trace-preview">
      <div className="trace-preview__heading">
        <span>{label}</span>
        <span className="trace-preview__state">{tracePreviewLabel(preview.state)}</span>
        {preview.format === 'json' && preview.state === 'available' ? (
          <span className="trace-preview__format">JSON</span>
        ) : null}
      </div>
      {preview.text === null ? (
        <p className="trace-preview__empty">
          {preview.state === 'omitted'
            ? `内容已省略${preview.reason === 'content_limit_exceeded' ? '（超出展示限制）' : ''}`
            : '未提供'}
        </p>
      ) : (
        <>
          <pre className="trace-preview__text">{preview.text}</pre>
          <TraceCopyButton source={preview.text} label={`${label}预览`} />
        </>
      )}
    </div>
  );
}

function TraceToolView({ tool }: { readonly tool: TraceTool }) {
  return (
    <details className="trace-tool">
      <summary>
        <span className="trace-tool__name">{tool.name}</span>
        <span className={`trace-tool__status trace-tool__status--${tool.status}`}>
          {traceToolStatusLabel(tool.status)}
        </span>
        <span className="trace-tool__identity">
          {tool.identity === 'missing'
            ? '身份缺失'
            : tool.identity === 'ambiguous'
              ? '归属不明确'
              : '真实调用 ID'}
        </span>
      </summary>
      <div className="trace-tool__body">
        {tool.toolCallId === null ? (
          <p className="trace-note">没有真实 toolCallId；此记录不与其他片段合并。</p>
        ) : (
          <p className="trace-note">
            调用 ID：<code>{tool.toolCallId}</code>
          </p>
        )}
        {tool.identity === 'ambiguous' ? (
          <p className="trace-note">同一 ID 存在多个 assistant 归属，未跨归属合并。</p>
        ) : null}
        {tool.startMissing ? <p className="trace-note">开始记录缺失；不补造开始。</p> : null}
        {tool.resultMissing ? <p className="trace-note">结果未提供；不把执行成功当作工具成功。</p> : null}
        {tool.status === 'unknown' && tool.resultMissing ? (
          <p className="trace-note">执行终态已记录，但工具结果未提供。</p>
        ) : null}
        <details className="trace-fragments">
          <summary>记录片段 · {tool.fragments.length}</summary>
          <ul>
            {tool.fragments.map((fragment) => (
              <li key={`${fragment.sequence}:${fragment.kind}`}>
                <details>
                  <summary>
                    <span>#{fragment.sequence} · {fragment.label}</span>
                    {fragment.preview ? (
                      <small>{tracePreviewLabel(fragment.preview.state)}</small>
                    ) : null}
                  </summary>
                  {fragment.preview ? (
                    <TracePreviewView preview={fragment.preview} label="片段内容" />
                  ) : (
                    <p className="trace-note">该记录未提供可展示内容。</p>
                  )}
                </details>
              </li>
            ))}
          </ul>
        </details>
        <TracePreviewView preview={tool.input} label="输入" />
        <TracePreviewView preview={tool.output} label="输出" />
        <TracePreviewView preview={tool.error} label="错误" />
      </div>
    </details>
  );
}

function TraceEventView({ event }: { readonly event: Extract<TraceItem, { kind: 'event' }>['event'] }) {
  return (
    <div className={`trace-event trace-event--${event.kind}`}>
      <div className="trace-event__heading">
        <span>{event.label}</span>
        {event.recordCount > 1 ? <small>{event.recordCount} 条记录</small> : null}
      </div>
      {event.preview ? <TracePreviewView preview={event.preview} label="内容" /> : null}
    </div>
  );
}

function TraceUsageView({ usage }: { readonly usage: TraceUsage | null }) {
  if (usage === null) {
    return <p className="trace-note">原生用量：未提供。</p>;
  }
  const source =
    usage.source === 'reconciled'
      ? '对账补全'
      : usage.source === 'usage'
        ? '原生用量事件'
        : '状态记录';
  return (
    <div className="trace-usage">
      <h3>原生报告用量</h3>
      <p className="trace-note">
        来源：{source}
        {usage.gap ? '（存在流缺口，缺失字段不补 0）' : ''}
      </p>
      {usage.tokens ? (
        <dl className="trace-usage__list">
          {usage.tokens.input !== undefined ? (
            <div><dt>输入</dt><dd>{usage.tokens.input}</dd></div>
          ) : null}
          {usage.tokens.output !== undefined ? (
            <div><dt>输出</dt><dd>{usage.tokens.output}</dd></div>
          ) : null}
          {usage.tokens.reasoning !== undefined ? (
            <div><dt>推理</dt><dd>{usage.tokens.reasoning}</dd></div>
          ) : null}
          {usage.tokens.cacheRead !== undefined ? (
            <div><dt>缓存读取</dt><dd>{usage.tokens.cacheRead}</dd></div>
          ) : null}
          {usage.tokens.cacheWrite !== undefined ? (
            <div><dt>缓存写入</dt><dd>{usage.tokens.cacheWrite}</dd></div>
          ) : null}
        </dl>
      ) : null}
      {usage.cost !== undefined ? (
        <p className="trace-note">费用：{String(usage.cost)}（币种未提供）</p>
      ) : null}
    </div>
  );
}

function TraceModelView({ snapshot }: { readonly snapshot: ExecutionSnapshot | undefined }) {
  if (snapshot === undefined) {
    return <p className="trace-note">请求/实际模型：执行信息未加载。</p>;
  }
  const requested = snapshot.requestedModel;
  const reported = snapshot.reportedModel;
  return (
    <div className="trace-model">
      <h3>模型</h3>
      <p>
        请求：{requested.providerId} / {requested.modelId}
        {requested.variant ? ` · ${requested.variant}` : ''}
      </p>
      <p>
        实际：{reported
          ? `${reported.providerId} / ${reported.modelId}${reported.variant ? ` · ${reported.variant}` : ''}`
          : '未核验'}
      </p>
    </div>
  );
}

export function ExecutionTracePanel({
  trace,
  snapshot,
  chatId
}: {
  readonly trace: ExecutionTrace;
  readonly snapshot: ExecutionSnapshot | undefined;
  readonly chatId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(TRACE_BATCH);
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const view = applyExecutionSnapshot(trace, snapshot);
  const toggle = (): void => {
    const next = !open;
    setOpen(next);
    if (!next) triggerRef.current?.focus();
    setLimit(TRACE_BATCH);
  };
  const visible = view.items.slice(0, limit);
  return (
    <div className="execution-trace-entry">
      <button
        type="button"
        ref={triggerRef}
        className="execution-trace-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
      >
        <Terminal size={14} aria-hidden="true" />
        执行记录
        {view.recordCount > 0 ? ` · ${view.recordCount}` : ''}
      </button>
      {open ? (
        <section id={panelId} className="execution-trace" aria-label="执行记录">
          <div className="execution-trace__heading">
            <div>
              <strong>执行记录</strong>
              <p className="trace-note">
                仅显示本 Chat 已加载的公开记录；不是完整原生 Trace。
              </p>
            </div>
            <button type="button" className="quiet-button" onClick={toggle}>
              收起
            </button>
          </div>
          {view.hasGap ? <p className="trace-note">包含对账补全/流缺口记录。</p> : null}
          {view.hasUnknown ? <p className="trace-note">包含未识别记录；不显示原始数据。</p> : null}
          {view.terminalOutcome === null && snapshot !== undefined &&
          ['succeeded', 'failed', 'interrupted'].includes(snapshot.state) ? (
            <p className="trace-note">执行快照已终止；终态记录尚未加载。</p>
          ) : null}
          {view.terminalOutcome === null ? (
            <p className="trace-note">尚无终态记录。</p>
          ) : (
            <p className="trace-note">终态：{view.terminalOutcome}</p>
          )}
          {view.items.length === 0 ? (
            <p className="trace-note">该轮没有已加载的公开执行记录。</p>
          ) : (
            <div className="trace-items">
              {visible.map((item) =>
                item.kind === 'tool' ? (
                  <TraceToolView key={item.tool.key} tool={item.tool} />
                ) : (
                  <TraceEventView key={item.event.key} event={item.event} />
                )
              )}
            </div>
          )}
          {limit < view.items.length ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => setLimit((value) => value + TRACE_BATCH)}
            >
              显示更多（剩余 {view.items.length - limit}）
            </button>
          ) : null}
          <TraceUsageView usage={view.usage} />
          <TraceModelView snapshot={snapshot} />
          {chatId === undefined ? null : (
            <TurnSnapshotPanel chatId={chatId} executionId={trace.executionId} />
          )}
        </section>
      ) : null}
    </div>
  );
}

function ExecutionFacts({ snapshot }: { readonly snapshot: ExecutionSnapshot | undefined }) {
  if (!snapshot) return null;
  const requested = snapshot.requestedModel;
  const reported = snapshot.reportedModel;
  return (
    <details className="execution-facts">
      <summary>模型与状态</summary>
      <dl>
        <div>
          <dt>请求模型</dt>
          <dd>
            {requested.providerId} / {requested.modelId}
            {requested.variant ? ` · ${requested.variant}` : ''}
          </dd>
        </div>
        <div>
          <dt>实际模型</dt>
          <dd>
            {reported
              ? `${reported.providerId} / ${reported.modelId}${reported.variant ? ` · ${reported.variant}` : ''}`
              : '未核验'}
          </dd>
        </div>
        <div>
          <dt>状态</dt>
          <dd>
            {snapshot.state}
            {snapshot.reasonCode ? ` · ${reasonLabel(snapshot.reasonCode)}` : ''}
          </dd>
        </div>
      </dl>
    </details>
  );
}

const TERMINAL_EXECUTION_STATES = new Set(['succeeded', 'failed', 'interrupted']);

function approvalIntentStatus(intent: ApprovalReplyIntent): string {
  if (intent.phase === 'submitting') return '正在提交审批…';
  if (intent.phase === 'accepted') {
    return '已提交，等待结果。此状态不代表已允许或执行已恢复。';
  }
  if (intent.phase === 'refused') {
    return `审批未被受理：${reasonLabel(intent.reasonCode) ?? '请求被拒绝'}。该请求不会从此页重新提交。`;
  }
  return '结果未确认；不会自动重试。只读核对不会再次提交。';
}

function sameNativeSession(
  left: ChatSummary['nativeSessionRef'],
  right: ExecutionSnapshot['nativeSessionRef']
): boolean {
  if (left === undefined || right === undefined) return true;
  return left.runtimeId === right.runtimeId && left.sessionId === right.sessionId;
}

function focusApprovalFallback(root: HTMLElement | null): void {
  if (root === null) return;
  const stop = root.querySelector<HTMLButtonElement>('.composer__stop');
  if (stop !== null && !stop.disabled) {
    stop.focus();
    return;
  }
  const input = root.querySelector<HTMLTextAreaElement>('.composer textarea');
  if (input !== null && !input.disabled) input.focus();
}

function UserMessageContent({
  input,
  onOpenChat
}: {
  readonly input: ChatInput;
  readonly onOpenChat?: (chatId: string) => void;
}) {
  const query = useContext(ThreadFindContext);
  const [expanded, setExpanded] = useState(false);
  const [measuredOverflow, setMeasuredOverflow] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const parsedSkill = parseFormattedSkillMessage(input.text);
  const body = parsedSkill === null ? input.text : parsedSkill.body;
  const parsedShare = parseConversationShareMessage(body);
  const lineCount = body === '' ? 1 : body.split(/\r?\n/).length;
  const foldable = parsedShare === null && (lineCount > 8 || body.length > 480 || measuredOverflow);

  useLayoutEffect(() => {
    if (parsedShare !== null) return;
    const element = wrapRef.current;
    if (element === null) return;
    const measure = () => {
      if (element.scrollHeight > 200) setMeasuredOverflow(true);
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [body, parsedShare]);

  if (parsedShare !== null) {
    const block = (
      <ConversationShareMessageBlock
        rawText={body}
        onOpenChat={onOpenChat}
        renderTrailingNote={(note) => (
          <p className="user-text">{highlightFindString(note, query, input.inputId)}</p>
        )}
      />
    );
    if (parsedSkill !== null) {
      return (
        <div className="user-skill-message">
          <span className="user-skill-badge">
            <span>✦ {parsedSkill.skillName}</span>
          </span>
          {block}
        </div>
      );
    }
    return block;
  }

  const textNode = (
    <p className="user-text">{highlightFindString(body, query, input.inputId)}</p>
  );

  return (
    <>
      {parsedSkill !== null ? (
        <div className="user-skill-message">
          <span className="user-skill-badge">
            <span>✦ {parsedSkill.skillName}</span>
          </span>
          {body !== '' ? (
            <div
              ref={wrapRef}
              className={`user-text-wrap${foldable && !expanded ? ' is-collapsed' : ''}`}
            >
              <p className="user-text">{highlightFindString(body, query, input.inputId)}</p>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          ref={wrapRef}
          className={`user-text-wrap${foldable && !expanded ? ' is-collapsed' : ''}`}
        >
          {textNode}
        </div>
      )}
      {foldable ? (
        <button
          type="button"
          className="user-text-fold"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : `展开全部（${lineCount} 行）`}
        </button>
      ) : null}
    </>
  );
}

function ChatMessages({
  chat,
  records,
  turns,
  role,
  roles = [],
  configs = [],
  runtimes = [],
  activeRuntime,
  onTriggerSlash,
  onTriggerAtMention,
  onOpenWorkspaceFiles,
  onOpenDiffInDrawer,
  onApprove,
  onCheckApproval,
  checkingApprovalKey,
  executionModels,
  priorityCancellations,
  onEditAndResend,
  onRetryTurn,
  onForkTurn,
  onQuoteText,
  onOpenChat,
  onOpenTurnShare,
  onOpenWorkspaceFile,
  workspaceFileIndex,
  canRetryTurn,
  unreadTurnIndex,
  composerTextareaRef
}: {
  readonly chat: ChatSummary;
  readonly records: readonly ChatRecord[];
  readonly turns: readonly ChatTurn[];
  readonly role: RoleSummary | undefined;
  readonly roles?: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly activeRuntime?: RuntimeInstallation;
  readonly onTriggerSlash: () => void;
  readonly onTriggerAtMention: () => void;
  readonly onOpenWorkspaceFiles: () => void;
  readonly onOpenDiffInDrawer?: (request: TurnDiffReviewRequest) => void;
  readonly onApprove: (
    turn: ChatTurn,
    decision: 'once' | 'reject',
    trigger: HTMLButtonElement
  ) => Promise<void>;
  readonly onCheckApproval: (intent: ApprovalReplyIntent) => Promise<void>;
  readonly checkingApprovalKey: string | null;
  readonly executionModels: Readonly<Record<string, ExecutionSnapshot>>;
  readonly priorityCancellations: ReadonlyMap<string, string>;
  readonly onEditAndResend: (input: ChatInput) => void;
  readonly onRetryTurn: (input: ChatInput) => void;
  readonly onForkTurn: (turnIndex: number) => void;
  readonly onQuoteText: (text: string) => void;
  readonly onOpenChat?: (chatId: string) => void;
  readonly onOpenTurnShare?: (request: {
    readonly mode: TaskShareMode;
    readonly selectedTurnIndices?: readonly number[];
  }) => void;
  readonly onOpenWorkspaceFile: (target: WorkspaceFileTarget) => void;
  readonly workspaceFileIndex?: WorkspaceFileIndex;
  readonly canRetryTurn: boolean;
  readonly unreadTurnIndex: number | null;
  readonly composerTextareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const chatId = chat.chatId;
  const rootRef = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [activeTurnIndex, setActiveTurnIndex] = useState(0);
  const [bubbleContextMenu, setBubbleContextMenu] = useState<{
    readonly anchor: StudioContextMenuAnchor;
    readonly completedTurnNumber: number | null;
    readonly text: string;
  } | null>(null);
  const completedTurnNumberByInputId = useMemo(() => {
    const settled = new Set(['succeeded', 'failed', 'interrupted']);
    const map = new Map<string, number>();
    let idx = 0;
    for (const turn of turns) {
      if (
        (turn.input.kind === 'message' || turn.input.kind === undefined) &&
        settled.has(turn.input.status)
      ) {
        idx += 1;
        map.set(turn.input.inputId, idx);
      }
    }
    return map;
  }, [turns]);
  const openBubbleMenu = useCallback(
    (
      payload: { readonly completedTurnNumber: number | null; readonly text: string },
      anchor: StudioContextMenuAnchor
    ) => {
      const selected =
        typeof window !== 'undefined' ? window.getSelection()?.toString().trim() ?? '' : '';
      setBubbleContextMenu({
        anchor,
        completedTurnNumber: payload.completedTurnNumber,
        text: selected !== '' ? selected : payload.text
      });
    },
    []
  );
  const bindBubbleContextMenu = useContextMenuTrigger(openBubbleMenu);
  const bubbleContextMenuItems = useMemo<readonly StudioContextMenuItem[]>(() => {
    if (bubbleContextMenu === null) return [];
    const { completedTurnNumber, text } = bubbleContextMenu;
    const canShare = onOpenTurnShare !== undefined && chat.status !== 'archived';
    const items: StudioContextMenuItem[] = [];
    if (canShare) {
      items.push({
        key: 'share-this-turn',
        label: '分享此轮到其他对话…',
        icon: <Share2 size={13} />,
        disabled: completedTurnNumber === null,
        note: completedTurnNumber === null ? '需本轮完成' : undefined,
        onSelect: () => {
          if (completedTurnNumber === null) return;
          onOpenTurnShare({
            mode: 'selected_turns',
            selectedTurnIndices: [completedTurnNumber]
          });
        }
      });
      items.push({
        key: 'share-multi-turns',
        label: '多选几轮分享…',
        icon: <ListChecks size={13} />,
        onSelect: () => {
          onOpenTurnShare({ mode: 'selected_turns' });
        }
      });
    }
    items.push({
      key: 'quote-to-composer',
      label: '引用到输入框',
      icon: <Quote size={13} />,
      dividerBefore: items.length > 0,
      disabled: text.trim() === '' || chat.status === 'archived',
      onSelect: () => {
        if (text.trim() !== '') onQuoteText(text.trim());
      }
    });
    items.push({
      key: 'copy-message',
      label: '复制消息内容',
      icon: <Copy size={13} />,
      disabled: text.trim() === '',
      onSelect: () => {
        if (text.trim() !== '') {
          void navigator.clipboard?.writeText(text);
        }
      }
    });
    return items;
  }, [bubbleContextMenu, chat.status, onOpenTurnShare, onQuoteText]);
  const getMessagesContainer = useCallback(() => scrollRef.current, []);
  const lastTurn = turns.at(-1);
  const contentVersion = `${turns.length}:${lastTurn?.input.updatedAt ?? ''}:${
    lastTurn?.assistant?.text.length ?? 0
  }`;
  const { scrollRef, contentRef, showJump, jump, handleScroll } = useStickToBottom({
    chatId,
    contentVersion
  });
  const localPlacement = useMemo(
    () => placeLocalCommands(turns, records, chatId),
    [turns, records, chatId]
  );
  const shellPlacement = useMemo(
    () => placeShellCommands(turns, records, chatId),
    [turns, records, chatId]
  );
  const directoryPlacement = useMemo(
    () => placeDirectoryChanged(turns, records, chatId),
    [turns, records, chatId]
  );
  const contextBoundaryPlacement = useMemo(
    () => placeContextBoundaries(turns, records, chatId),
    [turns, records, chatId]
  );
  const compactedPlacement = useMemo(
    () => placeCompactedEntries(turns, records, chatId),
    [turns, records, chatId]
  );
  const handoffPlacement = useMemo(
    () => placeRuntimeHandoffs(turns, records, chatId),
    [turns, records, chatId]
  );
  const localCommandCount = useMemo(
    () =>
      localPlacement.trailing.length +
      [...localPlacement.beforeInput.values()].reduce(
        (total, entries) => total + entries.length,
        0
      ) +
      shellPlacement.trailing.length +
      [...shellPlacement.beforeInput.values()].reduce(
        (total, entries) => total + entries.length,
        0
      ),
    [localPlacement, shellPlacement]
  );

  const handleMessagesScroll = () => {
    handleScroll();
    const container = scrollRef.current;
    if (container === null) return;
    const groups = [...container.querySelectorAll<HTMLElement>('[data-turn-index]')];
    let active = 0;
    for (const group of groups) {
      const index = Number(group.dataset.turnIndex ?? '0');
      if (group.offsetTop <= container.scrollTop + container.clientHeight * 0.4) {
        active = index;
      }
    }
    setActiveTurnIndex(active);
  };

  const jumpToTurn = (index: number) => {
    const container = scrollRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-turn-index="${index}"]`);
    target?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    setActiveTurnIndex(index);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f') return;
      if (hasOpenOverlay()) return;
      event.preventDefault();
      setFindOpen(true);
      window.requestAnimationFrame(() =>
        rootRef.current
          ?.querySelector<HTMLInputElement>('[aria-label="在当前对话中查找"]')
          ?.focus()
      );
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  return (
    <ThreadFindContext.Provider value={findQuery}>
    <div className="messages-wrap" ref={rootRef}>
      <ThreadFindBar
        open={findOpen}
        query={findQuery}
        onQueryChange={setFindQuery}
        onClose={() => {
          setFindOpen(false);
          setFindQuery('');
        }}
        contentVersion={contentVersion}
        getContainer={getMessagesContainer}
        returnFocusRef={composerTextareaRef}
      />
      <TimelineMinimap
        turns={turns}
        activeIndex={activeTurnIndex}
        onJump={jumpToTurn}
      />
      <div className="messages" ref={scrollRef} onScroll={handleMessagesScroll}>
        <div className="messages__content" ref={contentRef}>
        {turns.length === 0 &&
        localCommandCount === 0 &&
        contextBoundaryPlacement.count === 0 &&
        compactedPlacement.count === 0 &&
        handoffPlacement.count === 0 ? (
          <div className="chat-welcome">
            <div className="chat-welcome__brand" aria-hidden="true">
              {activeRuntime ? (
                <RuntimeBrandIcon
                  kind={activeRuntime.kind}
                  brand={activeRuntime.brand}
                  size={28}
                />
              ) : (
                <Bot size={24} />
              )}
            </div>
            <h2>和 {role?.name ?? '这个角色'} 开始</h2>
            <p>{role?.description || '在这个聊天中发送第一条消息。'}</p>
            <div className="chat-welcome__meta">
              {activeRuntime ? (
                <span>{runtimeDisplayName(activeRuntime.kind, activeRuntime.brand)}</span>
              ) : null}
              <span>{welcomeModelLabel(chat, role, configs)}</span>
              <span>{thinkingLabel(chat, role, configs)}</span>
            </div>
            <p className="muted">第一条消息发送前不会启动模型。</p>
            <div className="chat-welcome__guides" role="group" aria-label="快捷入口">
              <button
                type="button"
                className="chat-welcome__guide"
                disabled={chat.status === 'archived'}
                onClick={onTriggerSlash}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span>/ 命令与技能</span>
              </button>
              <button
                type="button"
                className="chat-welcome__guide"
                disabled={chat.status === 'archived'}
                onClick={onTriggerAtMention}
              >
                <AtSign size={13} aria-hidden="true" />
                <span>引用工作区文件</span>
              </button>
              <button
                type="button"
                className="chat-welcome__guide"
                onClick={onOpenWorkspaceFiles}
              >
                <FolderTree size={13} aria-hidden="true" />
                <span>工作区文件树</span>
              </button>
            </div>
          </div>
        ) : null}

        {turns.map((turn, turnIndex) => {
          const assistant = turn.assistant;
          const traceView =
            assistant === null
              ? null
              : applyExecutionSnapshot(
                  assistant.trace,
                  executionModels[assistant.executionId]
                );
          const responsible = turn.input.responsibleRole;
          const turnRole =
            responsible === undefined
              ? undefined
              : roles.find((candidate) => candidate.roleId === responsible.roleId);
          const turnConfig =
            turnRole?.runtimeConfigId === undefined
              ? undefined
              : configs.find((candidate) => candidate.runtimeConfigId === turnRole.runtimeConfigId);
          const turnRuntime =
            turnConfig?.runtimeId === undefined
              ? undefined
              : runtimes.find((candidate) => candidate.runtimeId === turnConfig.runtimeId);
          const approvalIntents = assistant
            ? getApprovalReplyIntents(chat.chatId).filter(
                (intent) => intent.executionId === assistant.executionId
              )
            : [];
          const cardRequestId =
            assistant?.approval?.requestId ?? assistant?.approvalRecord?.requestId;
          const cardIntent =
            cardRequestId === undefined
              ? (approvalIntents.at(-1) ?? null)
              : (approvalIntents.find((intent) => intent.requestId === cardRequestId) ??
                null);
          const keyRequestId = cardIntent?.requestId ?? cardRequestId;
          const primaryDetails =
            assistant?.approval ??
            (keyRequestId === undefined
              ? null
              : approvalRecordFor(records, assistant!.executionId, keyRequestId));
          const extraIntents = approvalIntents.filter(
            (intent) => intent.requestId !== keyRequestId
          );
          const approvalKey =
            assistant !== null && keyRequestId !== undefined
              ? `${chat.chatId}:${assistant.executionId}:${keyRequestId}`
              : null;
          const approvalSnapshot = assistant
            ? executionModels[assistant.executionId]
            : undefined;
          const approvalTargetCurrent =
            assistant !== null &&
            chat.status === 'active' &&
            chat.currentInputId === turn.input.inputId &&
            chat.currentExecutionId === assistant.executionId &&
            assistant.terminalOutcome === null &&
            !TERMINAL_EXECUTION_STATES.has(chat.currentExecutionState ?? '') &&
            !TERMINAL_EXECUTION_STATES.has(approvalSnapshot?.state ?? '') &&
            sameNativeSession(chat.nativeSessionRef, approvalSnapshot?.nativeSessionRef);
          const canApprove =
            assistant !== null &&
            assistant.approval !== null &&
            approvalTargetCurrent &&
            cardIntent === null &&
            approvalKey !== null;
          const beforeCommands =
            localPlacement.beforeInput.get(turn.input.inputId) ?? [];
          const beforeShells =
            shellPlacement.beforeInput.get(turn.input.inputId) ?? [];
          const beforeDirectories =
            directoryPlacement.beforeInput.get(turn.input.inputId) ?? [];
          const beforeBoundaries =
            contextBoundaryPlacement.beforeInput.get(turn.input.inputId) ?? [];
          const beforeCompacted =
            compactedPlacement.beforeInput.get(turn.input.inputId) ?? [];
          const beforeHandoffs =
            handoffPlacement.beforeInput.get(turn.input.inputId) ?? [];
          const parsedUserSkill = parseFormattedSkillMessage(turn.input.text);
          const rawPromptText =
            parsedUserSkill === null ? turn.input.text : parsedUserSkill.body;
          const parsedUserShare = parseConversationShareMessage(rawPromptText);
          const copyableUserText =
            parsedUserShare !== null
              ? [
                  `对话分享：${parsedUserShare.sourceTitle}`,
                  parsedUserShare.cleanBodyMarkdown,
                  parsedUserShare.trailingNote
                ]
                  .filter((part) => part.trim() !== '')
                  .join('\n\n')
              : rawPromptText;
          const completedTurnNumber =
            completedTurnNumberByInputId.get(turn.input.inputId) ?? null;
          const beforeRows = [
            ...beforeCommands.map((entry) => ({
              kind: 'local' as const,
              sequence: entry.sequence,
              entry
            })),
            ...beforeShells.map((entry) => ({
              kind: 'shell' as const,
              sequence: entry.sequence,
              entry
            })),
            ...beforeDirectories.map((entry) => ({
              kind: 'directory' as const,
              sequence: entry.sequence,
              entry
            })),
            ...beforeBoundaries.map((entry) => ({
              kind: 'boundary' as const,
              sequence: entry.sequence,
              entry
            })),
            ...beforeCompacted.map((entry) => ({
              kind: 'compacted' as const,
              sequence: entry.sequence,
              entry
            })),
            ...beforeHandoffs.map((entry) => ({
              kind: 'handoff' as const,
              sequence: entry.sequence,
              entry
            }))
          ].sort((left, right) => left.sequence - right.sequence);
          return (
            <Fragment key={turn.input.inputId}>
              {beforeRows.length > 0 ? (
                <div
                  className="chat-interstitials"
                  role="group"
                  aria-label="本机命令和上下文分界记录"
                >
                  {beforeRows.map((row) =>
                    row.kind === 'local' ? (
                      <LocalCommandCard entry={row.entry} key={row.sequence} />
                    ) : row.kind === 'shell' ? (
                      <ShellCommandCard entry={row.entry} key={row.sequence} />
                    ) : row.kind === 'directory' ? (
                      <DirectoryChangedDivider entry={row.entry} key={row.sequence} />
                    ) : row.kind === 'boundary' ? (
                      <ContextBoundaryCard entry={row.entry} key={row.sequence} />
                    ) : row.kind === 'handoff' ? (
                      <RuntimeHandoffDivider
                        entry={row.entry}
                        runtimes={runtimes}
                        key={row.sequence}
                      />
                    ) : (
                      <CompactedDivider entry={row.entry} key={row.sequence} />
                    )
                  )}
                </div>
              ) : null}
              {unreadTurnIndex === turnIndex ? (
                <div className="chat-unread-divider" role="separator" aria-label="上次查看位置">
                  <span>以上为上次查看位置</span>
                </div>
              ) : null}
              <div className="turn-group" data-turn-index={turnIndex}>
              {turn.input.kind === 'directory_command' && turn.input.status === 'succeeded' ? (
                <div
                  className="chat-directory-divider"
                  role="separator"
                  title={directoryCommandDisplayPath(turn.input.text) ?? undefined}
                >
                  <Folder size={12} aria-hidden="true" />
                  <span>
                    工作区已切换至{' '}
                    {(() => {
                      const target = directoryCommandDisplayPath(turn.input.text);
                      if (target === null) return '新目录';
                      return target.split(/[/\\]+/).filter(Boolean).at(-1) ?? target;
                    })()}
                  </span>
                </div>
              ) : (
              <article
                className="turn turn--user"
                aria-label="用户消息"
                {...bindBubbleContextMenu({
                  completedTurnNumber,
                  text: copyableUserText
                })}
              >
                <div className="turn__bubble">
                  <UserMessageContent input={turn.input} onOpenChat={onOpenChat} />
                  {turn.input.attachments && turn.input.attachments.length > 0 ? (
                    <ul className="turn-attachments" aria-label="本次输入的附件">
                      {turn.input.attachments.map((attachment) => (
                        <li className="turn-attachment" key={attachment.attachmentId}>
                          <span className="turn-ref__path">{attachment.filename}</span>
                          <span className="turn-ref__source">
                            {attachment.contentType} · {attachment.sizeBytes} B · 提交时暂存
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {turn.input.projectRefs && turn.input.projectRefs.length > 0 ? (
                    <ul className="turn-refs" aria-label="本次输入的项目引用">
                      {turn.input.projectRefs.map((ref) => (
                        <li
                          className="turn-ref"
                          key={`${ref.relativePath}:${ref.lineStart ?? 'all'}-${ref.lineEnd ?? 'all'}`}
                        >
                          <span className="turn-ref__path">
                            {ref.relativePath}
                            {ref.lineStart === undefined
                              ? '（整个文件）'
                              : `:${ref.lineStart}-${ref.lineEnd}`}
                          </span>
                          <span className="turn-ref__source">提交时选段 · {ref.bytes} B</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {turn.input.priority ? (
                    <p className="turn__note">
                      优先发送
                      {hasUnresolvedDirectoryBefore(turns, turn.input)
                        ? ' · 等待前置目录命令'
                        : ' · 已选中'}
                    </p>
                  ) : priorityCancellations.has(turn.input.inputId) &&
                    turn.input.status === 'pending' ? (
                    <p className="turn__note">
                      优先发送已取消
                      {reasonLabel(priorityCancellations.get(turn.input.inputId))
                        ? ` · ${reasonLabel(priorityCancellations.get(turn.input.inputId))}`
                        : ''}
                    </p>
                  ) : null}
                  <div className="turn__meta">
                    <span className={`status-pill status-${turn.input.status}`}>
                      {turn.input.kind === 'directory_command'
                        ? directoryStatusLabel(turn.input)
                        : statusLabel(turn.input)}
                    </span>
                    {turn.input.status !== 'succeeded' &&
                    reasonLabel(turn.input.reasonCode) ? (
                      <span className="turn__note">{reasonLabel(turn.input.reasonCode)}</span>
                    ) : null}
                    <time dateTime={turn.input.createdAt}>{formatTime(turn.input.createdAt)}</time>
                  </div>
                  <div className="turn-user-actions">
                    <ChatCopyButton source={copyableUserText} kind="message" label="复制" />
                    <button
                      type="button"
                      className="quiet-button"
                      aria-label="编辑并重发"
                      disabled={chat.status === 'archived'}
                      onClick={() => onEditAndResend(turn.input)}
                    >
                      编辑并重发
                    </button>
                  </div>
                </div>
              </article>
              )}

              {assistant ? (() => {
                const turnSnapshot = executionModels[assistant.executionId];
                const requestedModel = turnSnapshot?.requestedModel;
                const verifiedModel = turnSnapshot?.reportedModel;
                const fallbackRequestedModel =
                  verifiedModel === undefined ? requestedModel : undefined;
                const displayModel = verifiedModel ?? fallbackRequestedModel;
                const modelMismatch =
                  verifiedModel !== undefined &&
                  requestedModel !== undefined &&
                  requestedModel.modelId !== verifiedModel.modelId;
                const modelBadgeClass =
                  verifiedModel === undefined
                    ? 'is-unverified'
                    : modelMismatch
                      ? 'is-mismatch'
                      : 'is-verified';
                return (
                <article
                  className="turn turn--assistant"
                  aria-label="助手回复"
                  {...bindBubbleContextMenu({
                    completedTurnNumber,
                    text: assistant.text
                  })}
                >
                  <div className="assistant-body">
                    <p className="assistant-role">
                      {turnRole?.avatar !== undefined && turnRole.avatar.trim() !== '' ? (
                        <ActorAvatar
                          name={turnRole.name}
                          avatar={turnRole.avatar}
                          size={14}
                        />
                      ) : turnRuntime ? (
                        <RuntimeBrandIcon
                          kind={turnRuntime.kind}
                          brand={turnRuntime.brand}
                          size={14}
                        />
                      ) : (
                        <Bot size={14} className="assistant-role__fallback-icon" aria-hidden="true" />
                      )}
                      <span>
                        {responsible === undefined
                          ? '助手 · 历史未记录负责智能体'
                          : turnRole?.name ?? '已记录智能体'}
                      </span>
                      {displayModel ? (
                        <span
                          className={`assistant-role__model ${modelBadgeClass}`}
                          title={
                            verifiedModel === undefined
                              ? '仅记录请求值，尚未由底层协议核验'
                              : modelMismatch
                                ? '底层协议回传模型与请求不一致'
                                : `${displayModel.providerId} / ${displayModel.modelId}`
                          }
                        >
                          {modelMismatch ? (
                            <AlertTriangle size={11} aria-hidden="true" />
                          ) : null}
                          <span>
                            {displayModel.modelId}
                            {displayModel.variant !== undefined &&
                            displayModel.variant.trim() !== '' &&
                            displayModel.variant.trim().toLowerCase() !== 'default'
                              ? ` · ${displayModel.variant.trim()}`
                              : ''}
                            {fallbackRequestedModel !== undefined
                              ? ' · 请求值（未核验）'
                              : modelMismatch && requestedModel !== undefined
                                ? ` · 请求 ${requestedModel.modelId}`
                                : ''}
                          </span>
                        </span>
                      ) : null}
                    </p>
                    {assistant.fromStreamGap ? (
                      <p className="stream-gap-note">
                        <Check size={13} aria-hidden="true" />
                        已通过核对补全首次回复
                      </p>
                    ) : null}
                    <TurnActivityTimeline
                      trace={traceView ?? assistant.trace}
                      reasoning={assistant.reasoning}
                      isRunning={assistant.isRunning}
                      hasReplyText={Boolean(assistant.text)}
                      startedAtMs={Date.parse(turn.input.createdAt)}
                      {...(assistant.terminalOutcome === null
                        ? {}
                        : { endedAtMs: Date.parse(turn.input.updatedAt) })}
                      autoExpandFailed
                      chatDirectory={chat.directory}
                      fileIndex={workspaceFileIndex}
                      onOpenWorkspaceFile={onOpenWorkspaceFile}
                    />
                    {assistant.text ? (
                      <ChatMarkdown
                        source={assistant.text}
                        chatId={chat.chatId}
                        chatDirectory={chat.directory}
                        fileIndex={workspaceFileIndex}
                        onOpenWorkspaceFile={onOpenWorkspaceFile}
                      />
                    ) : assistant.isRunning ? (
                      <p className="assistant-waiting">
                        <LoaderCircle size={15} className="spin" aria-hidden="true" />
                        正在生成…
                      </p>
                    ) : null}

                    {assistant !== null &&
                    (assistant.approval !== null || cardIntent !== null) &&
                    approvalKey !== null ? (
                      <div
                        className="approval-card"
                        role="group"
                        aria-label="权限请求"
                        data-approval-card={approvalKey}
                        data-approval-primary="true"
                        tabIndex={-1}
                        key={approvalKey}
                      >
                        <strong>{assistant.approval ? '需要你的授权' : '审批提交'}</strong>
                        {primaryDetails !== null ? (
                          <>
                            {primaryDetails.action ? (
                              <p>动作：{primaryDetails.action}</p>
                            ) : (
                              <p>当前执行请求权限，但未提供可显示的动作名称。</p>
                            )}
                            {primaryDetails.resources.length > 0 ? (
                              <p>范围：{primaryDetails.resources.join('、')}</p>
                            ) : (
                              <p>范围未提供；请谨慎决定。</p>
                            )}
                            {primaryDetails.message ? (
                              <p>{primaryDetails.message}</p>
                            ) : null}
                          </>
                        ) : (
                          <p>原始审批记录当前不可用；以下仅为本页已保留的提交状态。</p>
                        )}
                        {cardIntent !== null ? (
                          <div className="approval-card__intent">
                            <p
                              className="approval-card__status"
                              role="status"
                              tabIndex={-1}
                              data-approval-status={approvalKey}
                            >
                              {approvalIntentStatus(cardIntent)}
                            </p>
                            {cardIntent.phase !== 'submitting' ? (
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() => void onCheckApproval(cardIntent)}
                                disabled={checkingApprovalKey === approvalKey}
                              >
                                {checkingApprovalKey === approvalKey ? '核对中…' : '核对状态'}
                              </button>
                            ) : null}
                          </div>
                        ) : canApprove ? (
                          <div className="approval-card__actions">
                            <button
                              type="button"
                              className="primary-button"
                              onClick={(event) =>
                                void onApprove(turn, 'once', event.currentTarget)
                              }
                            >
                              允许一次
                            </button>
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={(event) =>
                                void onApprove(turn, 'reject', event.currentTarget)
                              }
                            >
                              拒绝
                            </button>
                          </div>
                        ) : (
                          <p className="approval-card__status" role="status">
                            当前轮已变化或审批状态不可操作；不会从此处提交。
                          </p>
                        )}
                      </div>
                    ) : null}

                    {extraIntents.map((intent) => {
                      const key = `${chat.chatId}:${assistant.executionId}:${intent.requestId}`;
                      const record = approvalRecordFor(
                        records,
                        assistant.executionId,
                        intent.requestId
                      );
                      return (
                        <div
                          className="approval-card approval-card--intent"
                          role="group"
                          aria-label="审批提交状态"
                          data-approval-card={key}
                          tabIndex={-1}
                          key={key}
                        >
                          <strong>审批提交</strong>
                          {record !== null ? (
                            <>
                              {record.action ? (
                                <p>动作：{record.action}</p>
                              ) : (
                                <p>当前执行请求权限，但未提供可显示的动作名称。</p>
                              )}
                              {record.resources.length > 0 ? (
                                <p>范围：{record.resources.join('、')}</p>
                              ) : (
                                <p>范围未提供；请谨慎决定。</p>
                              )}
                              {record.message ? <p>{record.message}</p> : null}
                            </>
                          ) : (
                            <p>原始审批记录当前不可用；以下仅为本页已保留的提交状态。</p>
                          )}
                          <p
                            className="approval-card__status"
                            role="status"
                            tabIndex={-1}
                            data-approval-status={key}
                          >
                            {approvalIntentStatus(intent)}
                          </p>
                          {intent.phase !== 'submitting' ? (
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={() => void onCheckApproval(intent)}
                              disabled={checkingApprovalKey === key}
                            >
                              {checkingApprovalKey === key ? '核对中…' : '核对状态'}
                            </button>
                          ) : null}
                        </div>
                      );
                    })}

                    {assistant.terminalOutcome === 'failed' ? (
                      <p className="assistant-error" role="status">
                        <AlertCircle size={14} aria-hidden="true" />
                        本轮失败；原始输入与执行事实已保留，不会自动重发。
                      </p>
                    ) : null}
                    {assistant.terminalOutcome === 'interrupted' ? (
                      <p className="assistant-note" role="status">
                        本轮已真实停止，队列已暂停。继续队列需要显式操作。
                      </p>
                    ) : null}
                    {assistant.terminalOutcome === 'unknown' ? (
                      <p className="assistant-error" role="status">
                        <AlertCircle size={14} aria-hidden="true" />
                        结果未确认；请核对原执行，不会自动换 ID 重试。
                      </p>
                    ) : null}

                    {assistant.terminalOutcome !== null &&
                    assistant.turnChangesSummary !== null &&
                    assistant.turnChangesSummary.fileCount > 0 ? (
                      <TurnChangesCard
                        chatId={chat.chatId}
                        executionId={assistant.executionId}
                        turnNumber={turnIndex + 1}
                        summary={assistant.turnChangesSummary}
                        hasWorkspaceDirectory={chat.directory !== undefined}
                        workspaceDirectoryChanged={
                          chat.directory === undefined ||
                          hasLaterSuccessfulDirectoryChange(turns, turnIndex)
                        }
                        {...(onOpenDiffInDrawer === undefined
                          ? {}
                          : { onOpenDiffInDrawer })}
                      />
                    ) : null}

                    <div className="assistant-footer">
                      {assistant.text ? (
                        <ChatCopyButton source={assistant.text} kind="reply" />
                      ) : null}
                      <button
                        type="button"
                        className="quiet-button"
                        aria-label="重试本轮"
                        disabled={!canRetryTurn}
                        onClick={() => onRetryTurn(turn.input)}
                      >
                        重试本轮
                      </button>
                      <button
                        type="button"
                        className="quiet-button"
                        aria-label="从此轮分叉新对话"
                        onClick={() => onForkTurn(turnIndex)}
                      >
                        分叉新对话
                      </button>
                      <ExecutionTracePanel
                        trace={assistant.trace}
                        snapshot={executionModels[assistant.executionId]}
                        chatId={chat.chatId}
                      />
                      <ExecutionFacts snapshot={executionModels[assistant.executionId]} />
                      <time dateTime={turn.input.updatedAt}>
                        {formatTime(turn.input.updatedAt)}
                      </time>
                    </div>
                  </div>
                </article>
                );
              })() : null}
              </div>
            </Fragment>
          );
        })}

        {localPlacement.trailing.length > 0 ||
        shellPlacement.trailing.length > 0 ||
        directoryPlacement.trailing.length > 0 ||
        contextBoundaryPlacement.trailing.length > 0 ||
        compactedPlacement.trailing.length > 0 ||
        handoffPlacement.trailing.length > 0 ? (
          <div
            className="chat-interstitials"
            role="group"
            aria-label="本机命令和上下文分界记录"
          >
            {[
              ...localPlacement.trailing.map((entry) => ({
                kind: 'local' as const,
                sequence: entry.sequence,
                entry
              })),
              ...shellPlacement.trailing.map((entry) => ({
                kind: 'shell' as const,
                sequence: entry.sequence,
                entry
              })),
              ...directoryPlacement.trailing.map((entry) => ({
                kind: 'directory' as const,
                sequence: entry.sequence,
                entry
              })),
              ...contextBoundaryPlacement.trailing.map((entry) => ({
                kind: 'boundary' as const,
                sequence: entry.sequence,
                entry
              })),
              ...compactedPlacement.trailing.map((entry) => ({
                kind: 'compacted' as const,
                sequence: entry.sequence,
                entry
              })),
              ...handoffPlacement.trailing.map((entry) => ({
                kind: 'handoff' as const,
                sequence: entry.sequence,
                entry
              }))
            ]
              .sort((left, right) => left.sequence - right.sequence)
              .map((row) =>
                row.kind === 'local' ? (
                  <LocalCommandCard entry={row.entry} key={row.sequence} />
                ) : row.kind === 'shell' ? (
                  <ShellCommandCard entry={row.entry} key={row.sequence} />
                ) : row.kind === 'directory' ? (
                  <DirectoryChangedDivider entry={row.entry} key={row.sequence} />
                ) : row.kind === 'boundary' ? (
                  <ContextBoundaryCard entry={row.entry} key={row.sequence} />
                ) : row.kind === 'handoff' ? (
                  <RuntimeHandoffDivider
                    entry={row.entry}
                    runtimes={runtimes}
                    key={row.sequence}
                  />
                ) : (
                  <CompactedDivider entry={row.entry} key={row.sequence} />
                )
              )}
          </div>
        ) : null}
        </div>
      </div>
      {showJump ? (
        <button type="button" className="jump-latest" aria-label="回到底部" onClick={jump}>
          <ChevronDown size={15} aria-hidden="true" />
          回到底部
        </button>
      ) : null}
      <AssistantSelectionToolbar containerRef={rootRef} onQuote={onQuoteText} />
      <StudioContextMenu
        open={bubbleContextMenu !== null}
        anchor={bubbleContextMenu?.anchor ?? null}
        ariaLabel="对话消息操作菜单"
        items={bubbleContextMenuItems}
        onClose={() => setBubbleContextMenu(null)}
      />
    </div>
    </ThreadFindContext.Provider>
  );
}

const EMPTY_ROLES: readonly RoleSummary[] = [];
const EMPTY_RUNTIMES: readonly RuntimeInstallation[] = [];
const EMPTY_RUNTIME_PREFS: Readonly<Record<string, string>> = {};
const EMPTY_RESOURCES: readonly ResourceSummary[] = [];

export function ChatWorkspace(props: ChatWorkspaceProps) {
  const [drawerOpenForShell, setDrawerOpenForShell] = useState(false);
  const [rightDockHost, setRightDockHost] = useState<HTMLDivElement | null>(null);

  return (
    <section className="chat-workspace" aria-label={props.chat.title}>
      <div
        className={`chat-workspace-body${
          drawerOpenForShell ? ' chat-workspace-body--drawer-open' : ''
        }`}
      >
        <div className="chat-workspace-stage">
          {props.tabsSlot}
          <ChatWorkspaceSession
            key={props.chat.chatId}
            {...props}
            rightDockHost={rightDockHost}
            onDrawerOpenChange={setDrawerOpenForShell}
          />
        </div>
        <div ref={setRightDockHost} className="chat-workspace-right-slot" />
      </div>
    </section>
  );
}

interface ChatWorkspaceSessionProps extends Omit<ChatWorkspaceProps, 'tabsSlot'> {
  readonly rightDockHost: HTMLDivElement | null;
  readonly onDrawerOpenChange: (open: boolean) => void;
}

function ChatWorkspaceSession({
  chat,
  role,
  roles = EMPTY_ROLES,
  configs,
  runtimes = EMPTY_RUNTIMES,
  runtimePreferences = EMPTY_RUNTIME_PREFS,
  runtimeStatuses = {},
  resources = EMPTY_RESOURCES,
  onFirstUserMessage,
  onWorkspaceSummary,
  mobileMenuButtonRef,
  onOpenMobileSidebar,
  rightPanelWidth,
  rightPanelMaxWidth,
  onRightPanelWidthChange,
  onRightPanelWidthReset,
  onRightDrawerDockedChange,
  rightDockHost,
  onDrawerOpenChange,
  onChatChanged,
  onUpdateChatMetadata,
  onSummarizeChatTitle,
  onArchive,
  onStartNewChat,
  onStartNewChatInDirectory,
  onOpenRoleSettings,
  chats,
  workspaceByChatId,
  onOpenChat,
  leftSidebarOpen,
  onToggleLeftSidebar
}: ChatWorkspaceSessionProps) {
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const reportedFirstMessageRef = useRef<string | null>(null);
  const reportedWorkspaceSummaryRef = useRef<string | null>(null);
  const onFirstUserMessageRef = useRef(onFirstUserMessage);
  onFirstUserMessageRef.current = onFirstUserMessage;
  const onWorkspaceSummaryRef = useRef(onWorkspaceSummary);
  onWorkspaceSummaryRef.current = onWorkspaceSummary;
  const [workspaceDrawerOpen, setWorkspaceDrawerOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceDrawerTab>('tree');
  const [turnDiffReview, setTurnDiffReview] = useState<TurnDiffReviewRequest | null>(null);
  const [turnShareIntent, setTurnShareIntent] = useState<{
    readonly mode: TaskShareMode;
    readonly selectedTurnIndices?: readonly number[];
  } | null>(null);
  const [diffLayoutRequest, setDiffLayoutRequest] = useState<{
    readonly layout: 'unified' | 'split';
    readonly seq: number;
  } | null>(null);
  const uiCommandCursorRef = useRef<{
    chatId: string;
    maxSeq: number;
    initialized: boolean;
  }>({
    chatId: chat.chatId,
    maxSeq: 0,
    initialized: false
  });
  const [workspaceRefreshToken, setWorkspaceRefreshToken] = useState(0);
  const [directorySwitchBusy, setDirectorySwitchBusy] = useState(false);
  const [mentionRefreshToken, setMentionRefreshToken] = useState(0);
  const workspaceToggleRef = useRef<HTMLButtonElement | null>(null);
  const standardRightPanelWidthRef = useRef<number | null>(null);
  const pendingFocusRestoreRef = useRef<'workspace' | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [isOverlayViewport, setIsOverlayViewport] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 1119px)').matches;
    }
    return window.innerWidth > 0 && window.innerWidth < 1120;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(max-width: 1119px)')
        : null;
    const update = () => {
      if (mq) {
        setIsOverlayViewport(mq.matches);
      } else {
        setIsOverlayViewport(window.innerWidth > 0 && window.innerWidth < 1120);
      }
    };
    update();
    mq?.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    return () => {
      mq?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  useLayoutEffect(() => {
    onDrawerOpenChange(workspaceDrawerOpen);
    onRightDrawerDockedChange?.(workspaceDrawerOpen && !isOverlayViewport);
    return () => {
      onRightDrawerDockedChange?.(false);
    };
  }, [isOverlayViewport, onDrawerOpenChange, onRightDrawerDockedChange, workspaceDrawerOpen]);

  useLayoutEffect(() => {
    if (workspaceDrawerOpen) return;
    const restoreTarget = pendingFocusRestoreRef.current;
    if (restoreTarget === null) return;
    pendingFocusRestoreRef.current = null;
    workspaceToggleRef.current?.focus();
  }, [workspaceDrawerOpen]);

  useEffect(() => {
    setWorkspaceDrawerOpen(false);
    setWorkspaceTab('tree');
    setWorkspaceFileTarget(null);
    setTurnDiffReview(null);
  }, [chat.chatId]);
  const activeRuntime = useMemo(() => {
    const config = configs.find((item) => item.runtimeConfigId === role?.runtimeConfigId);
    if (!config?.runtimeId) return undefined;
    return runtimes.find((item) => item.runtimeId === config.runtimeId);
  }, [configs, role?.runtimeConfigId, runtimes]);
  const imageCapabilityHint = useMemo(
    () => describeRuntimeImageCapability(activeRuntime),
    [activeRuntime]
  );
  const handleChatChanged = useCallback(
    (next: ChatSummary) => {
      onChatChanged(next);
    },
    [onChatChanged]
  );
  const data = useChatData(chat.chatId, chat, handleChatChanged);

  useEffect(() => {
    setWorkspaceFileTarget(null);
  }, [data.chat.directory]);

  useEffect(() => {
    if (onFirstUserMessageRef.current === undefined) return;
    const first = data.inputs.find(
      (input) => input.kind === 'message' && input.text.trim() !== ''
    );
    if (first === undefined) return;
    const key = `${data.chat.chatId}\0${first.inputId}`;
    if (reportedFirstMessageRef.current === key) return;
    reportedFirstMessageRef.current = key;
    onFirstUserMessageRef.current(data.chat.chatId, first.text);
  }, [data.chat.chatId, data.inputs]);
  const [draft, setDraft] = useState(() => loadChatDraft(chat.chatId).text);
  const [draftRefs, setDraftRefs] = useState<readonly ChatProjectRef[]>(
    () => loadChatDraft(chat.chatId).projectRefs
  );
  const [draftAttachments, setDraftAttachments] = useState<readonly ChatDraftAttachment[]>(
    () => loadChatDraft(chat.chatId).attachments
  );
  const activeModel = data.chat.settings.model ?? role?.model ?? configs.find((item) => item.runtimeConfigId === role?.runtimeConfigId)?.model;
  const activeNativeModel = activeRuntime === undefined || activeModel === undefined
    ? undefined
    : runtimeStatuses[activeRuntime.runtimeId]?.models?.find(
        (model) =>
          model.providerId === activeModel.providerId &&
          model.modelId === activeModel.modelId
      );
  const executionCapability = activeRuntime?.capabilities.execution;
  const imageInputUnsupported =
    (executionCapability?.status === 'supported' &&
      executionCapability.constraints?.images !== true) ||
    (activeNativeModel?.input !== undefined && !activeNativeModel.input.includes('image'));
  const imageInputBlockReason =
    imageInputUnsupported &&
    draftAttachments.some((attachment) => attachment.contentType.startsWith('image/'))
      ? '当前所选运行时或模型不支持图片输入，请先移除图片附件或切换到支持视觉的运行时/模型后再发送。'
      : null;
  const [draftActiveSkill, setDraftActiveSkill] = useState<string | null>(
    () => loadChatDraft(chat.chatId).activeSkill ?? null
  );
  const [draftPastedBlocks, setDraftPastedBlocks] = useState<
    readonly ChatPastedTextBlock[]
  >(() => loadChatDraft(chat.chatId).pastedBlocks ?? []);
  const [quotedText, setQuotedText] = useState<string | undefined>(
    () => loadChatDraft(chat.chatId).quotedText
  );
  const [workspaceFileTarget, setWorkspaceFileTarget] =
    useState<WorkspaceFileTarget | null>(null);
  const [trajectoryOpen, setTrajectoryOpen] = useState(false);
  const trajectoryTokenRef = useRef<symbol>(Symbol('raw-trajectory'));
  const trajectoryCloseRef = useRef<HTMLButtonElement>(null);
  const [draftUnsaved, setDraftUnsaved] = useState(false);
  const [projectContext, setProjectContext] = useState<ChatProjectContext | null>(null);
  const [directorySuggestions, setDirectorySuggestions] = useState<
    readonly ChatDirectorySuggestion[]
  >([]);
  const [directorySuggestionsState, setDirectorySuggestionsState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('idle');
  const directorySuggestionRequestRef = useRef<AbortController | null>(null);
  const directorySuggestionEpochRef = useRef(0);
  const directorySuggestionContextRef = useRef('');
  const directorySuggestionContext = useMemo(
    () => `${chat.chatId}\u0000${data.chat.directory ?? ''}`,
    [chat.chatId, data.chat.directory]
  );
  const draftRevisionRef = useRef(loadChatDraft(chat.chatId).revision);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const pendingSubmission = useSyncExternalStore(
    subscribePendingSubmissions,
    () => getPendingSubmission(chat.chatId),
    () => null
  );
  const localCommandIntent = useSyncExternalStore(
    subscribeLocalCommandIntents,
    () => getLocalCommandIntent(chat.chatId),
    () => null
  );
  const unresolvedLocalCommand =
    localCommandIntent !== null &&
    (localCommandIntent.phase === 'submitting' ||
      localCommandIntent.phase === 'unknown')
      ? localCommandIntent
      : null;
  const [localCommandBusy, setLocalCommandBusy] = useState(false);
  const [shellCommandBusy, setShellCommandBusy] = useState(false);
  const [checkingLocalCommand, setCheckingLocalCommand] = useState(false);
  const [localCommandNotice, setLocalCommandNotice] = useState<string | null>(null);
  const [localCommandCheck, setLocalCommandCheck] = useState<{
    readonly commandId: string;
    readonly status: 'not_found' | 'ambiguous';
  } | null>(null);
  const [localCommandRecords, setLocalCommandRecords] = useState<readonly ChatRecord[]>(
    []
  );
  const visibleRecords = useMemo(
    () => mergeRecords(data.records, localCommandRecords),
    [data.records, localCommandRecords]
  );
  const todoDockSummary = useMemo(() => {
    const fromRecords = extractTodoSummaryFromRecords(data.records, data.chat.updatedAt);
    if (fromRecords !== undefined) return fromRecords;
    let latestTodoUpdated: ChatRecord | undefined;
    for (const record of data.records) {
      if (record.kind === 'chat.todo_updated') latestTodoUpdated = record;
    }
    if (
      latestTodoUpdated !== undefined &&
      Array.isArray(latestTodoUpdated.data.items) &&
      latestTodoUpdated.data.items.length === 0 &&
      (data.chat.todoSummary === undefined ||
        latestTodoUpdated.createdAt >= data.chat.todoSummary.updatedAt)
    ) {
      return undefined;
    }
    return data.chat.todoSummary;
  }, [data.records, data.chat.updatedAt, data.chat.todoSummary]);
  const activeChatIdRef = useRef(chat.chatId);
  activeChatIdRef.current = chat.chatId;
  const mountedRef = useRef(true);
  const sendingRef = useRef(false);
  const localCommandBusyRef = useRef(false);
  const shellCommandBusyRef = useRef(false);
  const localCommandFocusRef = useRef<{
    readonly commandId: string;
    readonly element: HTMLElement;
    superseded: boolean;
    settled: boolean;
  } | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    // A directory request belongs to the chat that issued it. Switching chats
    // must not leave the new chat's picker disabled by the previous request.
    setDirectorySwitchBusy(false);
  }, [chat.chatId]);
  useEffect(() => {
    // Workspace-scoped passive observation: invalidate the one pending action
    // when the user moves pointer/focus away within this chat. It never
    // prevents, redirects or globally intercepts events.
    const root = workspaceRef.current;
    if (root === null) return;
    const observe = (event: Event) => {
      const action = localCommandFocusRef.current;
      if (action === null || action.settled || action.superseded) return;
      const target = event.target;
      if (
        target instanceof Node &&
        (target === action.element || action.element.contains(target))
      ) {
        return;
      }
      action.superseded = true;
    };
    root.addEventListener('pointerdown', observe, true);
    root.addEventListener('focusin', observe, true);
    return () => {
      root.removeEventListener('pointerdown', observe, true);
      root.removeEventListener('focusin', observe, true);
    };
  }, []);
  const focusComposerIfOwned = (owner: HTMLElement | null): void => {
    if (owner === null) return;
    const active = document.activeElement;
    const ownerGone = !owner.isConnected;
    const ownerDisabled =
      owner instanceof HTMLButtonElement || owner instanceof HTMLInputElement
        ? owner.disabled
        : false;
    const ownsFocus =
      active === owner ||
      ((ownerGone || ownerDisabled) &&
        (active === document.body || active === null));
    if (!ownsFocus) return;
    const composer = workspaceRef.current?.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label]'
    );
    if (composer !== null && composer !== undefined && !composer.disabled) {
      composer.focus();
    }
  };
  const currentFocusOwner = (): HTMLElement | null =>
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const focusComposerForAction = (
    commandId: string,
    fallback: HTMLElement | null
  ): void => {
    const action = localCommandFocusRef.current;
    if (action !== null && action.commandId === commandId) {
      if (action.settled) return;
      action.settled = true;
      if (action.superseded) return;
      focusComposerIfOwned(action.element);
      return;
    }
    focusComposerIfOwned(fallback);
  };
  const previousPendingRef = useRef<PendingSubmission | null>(pendingSubmission);
  const [checkingPending, setCheckingPending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [checkingApprovalKey, setCheckingApprovalKey] = useState<string | null>(null);
  const approvalIntentVersion = useSyncExternalStore(
    subscribeApprovalReplyIntents,
    getApprovalReplyIntentVersion,
    () => 0
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modelEffortBusy, setModelEffortBusy] = useState(false);
  const [modelEffortError, setModelEffortError] = useState<string | null>(null);
  const modelEffortBusyRef = useRef(false);
  const [planApprovalBusy, setPlanApprovalBusy] = useState(false);
  const [planApprovalError, setPlanApprovalError] = useState<string | null>(null);
  const approvingPlanRef = useRef(false);
  const [dismissedPlanApprovals, setDismissedPlanApprovals] = useState<
    ReadonlySet<string>
  >(new Set());
  const [pendingBusy, setPendingBusy] = useState<string | null>(null);
  const priorityIntent = useSyncExternalStore(
    subscribePriorityControl,
    () => getPriorityControl(chat.chatId),
    () => null
  );
  const [priorityBusy, setPriorityBusy] = useState(false);
  const priorityBusyRef = useRef(false);
  const contextRestartIntent = useSyncExternalStore(
    subscribeContextRestartIntents,
    () => getContextRestartIntent(chat.chatId),
    () => null
  );
  const [contextRestartOpen, setContextRestartOpen] = useState(false);
  const [contextRestartPlan, setContextRestartPlan] = useState<ContextRestartPlan | null>(null);
  const [contextRestartBusy, setContextRestartBusy] = useState(false);
  const contextRestartBusyRef = useRef(false);
  const [contextRestartError, setContextRestartError] = useState<string | null>(null);
  const [contextRestartNotice, setContextRestartNotice] = useState<string | null>(null);
  const contextRestartNoticeRef = useRef<HTMLParagraphElement | null>(null);
  const contextRestartErrorRef = useRef<HTMLParagraphElement | null>(null);
  const focusContextRestartErrorRef = useRef(false);
  const observedChatRef = useRef(data.chat);
  const observedInputsRef = useRef(data.inputs);
  const observedRecordsRef = useRef(data.records);
  const contextRestartObservedRecordsRef = useRef<{
    chatId: string;
    records: readonly ChatRecord[];
  }>({ chatId: chat.chatId, records: [] });
  observedChatRef.current = data.chat;
  observedInputsRef.current = data.inputs;
  observedRecordsRef.current = data.records;
  useEffect(() => {
    if (!focusContextRestartErrorRef.current || contextRestartError === null) return;
    focusContextRestartErrorRef.current = false;
    contextRestartErrorRef.current?.focus();
  }, [contextRestartError, contextRestartOpen]);
  const roleSwitchIntent = useSyncExternalStore(
    subscribeRoleSwitchIntents,
    () => getRoleSwitchIntent(chat.chatId),
    () => null
  );
  useEffect(() => {
    const current = getRoleSwitchIntent(chat.chatId);
    if (current?.phase === 'submitting' && !roleSwitchBusyRef.current) {
      const persisted = updateRoleSwitchIntent(
        chat.chatId,
        current.operationId,
        'unknown'
      );
      if (!persisted) {
        setRoleSwitchNotice(
          '原切换的本地状态未能更新；原 tuple 仍保留，可按原操作只读核对或显式重放。'
        );
      }
    }
  }, [chat.chatId, roleSwitchIntent?.phase]);
  useEffect(
    () => () => {
      roleSwitchReadRef.current?.abort();
      const current = getRoleSwitchIntent(chat.chatId);
      if (current?.phase === 'submitting') {
        updateRoleSwitchIntent(chat.chatId, current.operationId, 'unknown');
      }
    },
    [chat.chatId]
  );
  const [rolePickerOpen, setRolePickerOpen] = useState(false);
  const [roleSwitchBusy, setRoleSwitchBusy] = useState(false);
  const roleSwitchBusyRef = useRef(false);
  const [roleSwitchError, setRoleSwitchError] = useState<string | null>(null);
  const [roleSwitchNotice, setRoleSwitchNotice] = useState<string | null>(null);
  const [roleSwitchInitialTargetId, setRoleSwitchInitialTargetId] = useState<string | undefined>(undefined);
  const [roleSwitchRetryTargetId, setRoleSwitchRetryTargetId] = useState<string | undefined>(undefined);
  const roleSwitchOpenSnapshotRef = useRef<{
    readonly chatId: string;
    readonly revision: number;
    readonly fromRoleId: string;
  } | null>(null);
  const roleSwitchTargetSnapshotRef = useRef<{
    readonly roleId: string;
    readonly revision: number;
    readonly runtimeId: string;
  } | null>(null);
  const roleSwitchReadRef = useRef<AbortController | null>(null);
  const rolePickerOpenSeqRef = useRef(0);
  const rolePickerOpenModeRef = useRef<'menu' | 'retry' | null>(null);
  const rolePickerOpenCleanupRef = useRef<(() => void) | null>(null);
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const cancelRolePickerOpen = useCallback((): void => {
    if (rolePickerOpenModeRef.current === null) return;
    rolePickerOpenModeRef.current = null;
    rolePickerOpenSeqRef.current += 1;
    rolePickerOpenCleanupRef.current?.();
    rolePickerOpenCleanupRef.current = null;
  }, []);
  const [priorityNotice, setPriorityNotice] = useState<string | null>(null);
  const [priorityNoticeFor, setPriorityNoticeFor] = useState<{
    readonly inputId: string;
    readonly operationId: string;
    readonly expectedCurrentInputId: string;
  } | null>(null);
  const [priorityError, setPriorityError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const permissionBusyRef = useRef(false);
  const permissionUpdateSeqRef = useRef(0);
  const [compacting, setCompacting] = useState(false);
  const compactingRef = useRef(false);
  const [compactionError, setCompactionError] = useState<string | null>(null);
  const focusOwnerRef = useRef<{
    readonly operationId: string;
    readonly element: HTMLElement;
  } | null>(null);
  const programmaticFocusRef = useRef<HTMLElement | null>(null);
  const focusedApprovalNodeRef = useRef<HTMLElement | null>(null);
  const focusedApprovalTurnRef = useRef<Element | null>(null);
  const recordsRef = useRef(data.records);
  recordsRef.current = data.records;
  const approvalFocusRef = useRef<{
    readonly key: string;
    readonly chatId: string;
    readonly inputId: string;
    readonly executionId: string;
    readonly requestId: string;
    readonly operationId: string;
    readonly element: HTMLElement;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  const timeline = useMemo(
    () => buildChatTimeline(data.inputs, data.records),
    [data.inputs, data.records]
  );
  const unreadSnapshotRef = useRef<{
    readonly lastVisitedAt: string | undefined;
    readonly manualUnread: boolean;
  } | null>(null);
  if (unreadSnapshotRef.current === null) {
    const state = loadChatReadState();
    unreadSnapshotRef.current = {
      lastVisitedAt: state.lastVisitedAt[chat.chatId],
      manualUnread: state.manualUnread[chat.chatId] === true
    };
  }
  const [unreadTurnIndex, setUnreadTurnIndex] = useState<number | null>(null);
  const unreadResolvedRef = useRef(false);
  useEffect(() => {
    if (sending) {
      setUnreadTurnIndex(null);
      return;
    }
    if (unreadResolvedRef.current || timeline.turns.length === 0) return;
    unreadResolvedRef.current = true;
    const snapshot = unreadSnapshotRef.current;
    if (snapshot === null) return;
    if (snapshot.manualUnread) {
      setUnreadTurnIndex(timeline.turns.length - 1);
      return;
    }
    if (snapshot.lastVisitedAt === undefined) return;
    const index = timeline.turns.findIndex(
      (turn) => turn.input.updatedAt > snapshot.lastVisitedAt!
    );
    if (index > 0) setUnreadTurnIndex(index);
  }, [sending, timeline.turns]);
  useEffect(() => {
    if (!trajectoryOpen) return;
    pushOverlay(trajectoryTokenRef.current);
    trajectoryCloseRef.current?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopOverlay(trajectoryTokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setTrajectoryOpen(false);
      window.requestAnimationFrame(() => menuTriggerRef.current?.focus());
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(trajectoryTokenRef.current);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [trajectoryOpen]);
  const liveTurnDiffDirectoryChanged = useMemo(
    () =>
      turnDiffReview === null
        ? false
        : resolveLiveWorkspaceDirectoryChanged(
            timeline.turns,
            data.chat.directory,
            turnDiffReview
          ),
    [turnDiffReview, timeline.turns, data.chat.directory]
  );
  const executionIds = useMemo(
    () => modelReadExecutionIds(timeline.turns),
    [timeline.turns]
  );
  const [executionModels, setExecutionModels] = useState<
    Readonly<Record<string, ExecutionSnapshot>>
  >({});
  // Local commands and role switches are Chat control records, not execution
  // evidence. Keep them out of the execution-read key so a local-only or
  // role-only SSE/refresh does not re-run GET /api/executions for existing
  // turns; real records still do.
  const executionReadKey = useMemo(() => {
    const ids = executionIds.join('\u0000');
    const evidence = data.records
      .filter(
        (record) =>
          record.chatId === data.chat.chatId &&
          record.kind !== 'local_command' &&
          record.kind !== 'chat.role_switched' &&
          record.kind !== 'chat.context_boundary' &&
          record.kind !== 'chat.compacted'
      )
      .map(
        (record) =>
          `${record.sequence}:${record.executionId ?? ''}:${record.kind}`
      )
      .join('|');
    return `${ids}::${evidence}`;
  }, [data.chat.chatId, data.records, executionIds]);
  useEffect(() => {
    let alive = true;
    void Promise.all(
      executionIds.map((executionId) =>
        chatApi
          .getExecution(executionId)
          .then((snapshot) => [executionId, snapshot] as const)
          .catch(() => null)
      )
    ).then((entries) => {
      if (!alive) return;
      setExecutionModels(
        Object.fromEntries(entries.filter((entry) => entry !== null))
      );
    });
    return () => {
      alive = false;
    };
  }, [executionReadKey]);

  const currentState = data.chat.currentExecutionState;
  const running =
    data.chat.currentExecutionId !== undefined &&
    currentState !== undefined &&
    ['preparing', 'waiting', 'running'].includes(currentState);
  const [workspaceRecord, setWorkspaceRecord] = useState<{
    readonly chatId: string;
    readonly directory: string | undefined;
    readonly summary: ChatWorkspaceSummary;
  } | null>(null);
  const [workspaceSummaryState, setWorkspaceSummaryState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('idle');
  const [workspaceSummaryError, setWorkspaceSummaryError] = useState<string | null>(null);
  const workspaceSummarySeqRef = useRef(0);
  const workspaceSummaryAbortRef = useRef<AbortController | null>(null);
  const workspaceLatestContextRef = useRef({
    chatId: data.chat.chatId,
    directory: data.chat.directory
  });
  workspaceLatestContextRef.current = {
    chatId: data.chat.chatId,
    directory: data.chat.directory
  };
  const effectiveWorkspaceSummary =
    workspaceRecord !== null &&
    workspaceRecord.chatId === data.chat.chatId &&
    workspaceRecord.directory === data.chat.directory
      ? workspaceRecord.summary
      : null;
  const effectiveWorkspaceSummaryRef = useRef<ChatWorkspaceSummary | null>(null);
  effectiveWorkspaceSummaryRef.current = effectiveWorkspaceSummary;
  const prevRunningRef = useRef(running);

  const authoritativeRole = useMemo(
    () =>
      roles.find((item) => item.roleId === data.chat.roleId) ??
      (role?.roleId === data.chat.roleId ? role : undefined),
    [data.chat.roleId, role, roles]
  );
  const authoritativeRuntimeConfig = useMemo(
    () => configs.find((item) => item.runtimeConfigId === authoritativeRole?.runtimeConfigId),
    [authoritativeRole?.runtimeConfigId, configs]
  );
  const authoritativeActiveRuntime = useMemo(() => {
    if (!authoritativeRuntimeConfig?.runtimeId) return undefined;
    return runtimes.find((item) => item.runtimeId === authoritativeRuntimeConfig.runtimeId);
  }, [authoritativeRuntimeConfig?.runtimeId, runtimes]);

  const runtimeSupportsMountedSkills = useMemo(() => {
    if (
      authoritativeRole === undefined ||
      authoritativeRole.archived ||
      !authoritativeRole.runnable ||
      authoritativeActiveRuntime === undefined
    ) {
      return false;
    }
    const resourcesCap = authoritativeActiveRuntime.capabilities.resources;
    if (resourcesCap?.status !== 'supported') return false;
    const constraints = resourcesCap.constraints ?? {};
    if (constraints.mcpServerCredentialsRefused === true) return false;
    if (constraints.appendSystemPromptRefused === true) return false;
    return (
      Array.isArray(constraints.mcpTransports) && constraints.mcpTransports.includes('http')
    );
  }, [authoritativeActiveRuntime, authoritativeRole]);

  const {
    skills: authoritativeMountedSkills,
    ready: skillsVerificationReady
  } = useVerifiedMountedSkills({
    role: authoritativeRole,
    resources,
    runtimeSupportsMountedSkills,
    runtimeResolved:
      authoritativeRuntimeConfig !== undefined && authoritativeActiveRuntime !== undefined
  });

  useEffect(() => {
    if (
      !skillsVerificationReady ||
      pendingSubmission !== null ||
      sending ||
      localCommandBusy ||
      draftActiveSkill === null
    ) {
      return;
    }
    if (!authoritativeMountedSkills.some((skill) => skill.name === draftActiveSkill)) {
      const removedSkill = draftActiveSkill;
      const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
      const current = loadChatDraft(chat.chatId);
      const stored = updateChatDraft(
        chat.chatId,
        current.text,
        undefined,
        floor,
        undefined,
        null
      );
      draftRevisionRef.current = stored.revision;
      setDraftActiveSkill(null);
      setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
      setSendError(`已移除不可用技能 /${removedSkill}：当前智能体或运行时未挂载该技能。`);
    }
  }, [
    authoritativeMountedSkills,
    chat.chatId,
    draftActiveSkill,
    localCommandBusy,
    pendingSubmission,
    sending,
    skillsVerificationReady
  ]);

  const fetchWorkspaceSummary = useCallback(async () => {
    const targetChatId = data.chat.chatId;
    const targetDir = data.chat.directory;
    const seq = ++workspaceSummarySeqRef.current;
    workspaceSummaryAbortRef.current?.abort();
    workspaceSummaryAbortRef.current = null;

    if (targetDir === undefined) {
      setWorkspaceRecord({
        chatId: targetChatId,
        directory: undefined,
        summary: {
          chatId: targetChatId,
          status: 'no_directory',
          workspaceDirectory: null,
          directoryName: null,
          projectContextAuthorized: false,
          isGitRepo: false,
          git: null
        }
      });
      setWorkspaceSummaryState('ready');
      setWorkspaceSummaryError(null);
      return;
    }

    if (!isWorkspaceUuid(targetChatId)) {
      setWorkspaceRecord(null);
      setWorkspaceSummaryState('idle');
      setWorkspaceSummaryError(null);
      return;
    }

    const controller = new AbortController();
    workspaceSummaryAbortRef.current = controller;
    setWorkspaceSummaryState('loading');
    setWorkspaceSummaryError(null);

    try {
      const result = await chatApi.getChatWorkspace(targetChatId, controller.signal);
      if (
        controller.signal.aborted ||
        seq !== workspaceSummarySeqRef.current ||
        targetChatId !== workspaceLatestContextRef.current.chatId ||
        targetDir !== workspaceLatestContextRef.current.directory
      ) {
        return;
      }
      // Verify server-returned identity/workspaceDirectory matches targetDir (tree endpoints carry no
      // directory field and rely strictly on client generation + AbortController isolation).
      if (result.chatId !== targetChatId || result.workspaceDirectory !== targetDir) {
        setWorkspaceRecord(null);
        setWorkspaceSummaryState('error');
        setWorkspaceSummaryError('工作区目录已变更，请刷新重试。');
        return;
      }
      setWorkspaceRecord({
        chatId: targetChatId,
        directory: targetDir,
        summary: result
      });
      setWorkspaceSummaryState('ready');
      setWorkspaceSummaryError(null);
      const summaryKey = `${targetChatId}\0${targetDir}\0${result.git?.branch ?? ''}\0${result.git?.isWorktree === true ? '1' : '0'}`;
      if (reportedWorkspaceSummaryRef.current !== summaryKey) {
        reportedWorkspaceSummaryRef.current = summaryKey;
        onWorkspaceSummaryRef.current?.(targetChatId, result);
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        seq !== workspaceSummarySeqRef.current ||
        targetChatId !== workspaceLatestContextRef.current.chatId ||
        targetDir !== workspaceLatestContextRef.current.directory
      ) {
        return;
      }
      setWorkspaceSummaryState('error');
      setWorkspaceSummaryError(errorMessage(error));
    } finally {
      if (workspaceSummaryAbortRef.current === controller) {
        workspaceSummaryAbortRef.current = null;
      }
    }
  }, [data.chat.chatId, data.chat.directory]);

  useEffect(() => {
    void fetchWorkspaceSummary();
    return () => {
      workspaceSummaryAbortRef.current?.abort();
    };
  }, [fetchWorkspaceSummary]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;
    if (wasRunning && !running && data.chat.directory !== undefined) {
      void fetchWorkspaceSummary();
      setWorkspaceRefreshToken((count) => count + 1);
    }
  }, [data.chat.directory, fetchWorkspaceSummary, running]);

  const mentionBaseContextKey = `${data.chat.chatId}\u0000${data.chat.directory ?? ''}`;
  const mentionContextKey = `${mentionBaseContextKey}\u0000${mentionRefreshToken}`;
  const [mentionTreeState, setMentionTreeState] = useState<{
    readonly contextKey: string;
    readonly map: ReadonlyMap<string, readonly ChatWorkspaceTreeEntry[]>;
  }>(() => ({ contextKey: mentionContextKey, map: EMPTY_MENTION_TREE_MAP }));
  const mentionTreeStateRef = useRef(mentionTreeState);
  mentionTreeStateRef.current = mentionTreeState;
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionCrawledSucceededKey, setMentionCrawledSucceededKey] = useState<string | null>(null);
  const mentionSeqRef = useRef(0);
  const mentionAbortRef = useRef<{
    readonly ctxKey: string;
    readonly controller: AbortController;
  } | null>(null);
  const mentionBaseContextLatestRef = useRef('');
  const mentionRefreshTokenLatestRef = useRef(mentionRefreshToken);
  const mentionContextLatestRef = useRef('');
  const mentionCrawledContextRef = useRef<string | null>(null);
  mentionBaseContextLatestRef.current = mentionBaseContextKey;
  mentionRefreshTokenLatestRef.current = mentionRefreshToken;
  mentionContextLatestRef.current = mentionContextKey;

  useEffect(() => {
    const active = mentionAbortRef.current;
    if (active !== null && active.ctxKey !== mentionContextKey) {
      mentionSeqRef.current += 1;
      active.controller.abort();
      mentionAbortRef.current = null;
      setMentionLoading(false);
    } else if (active === null) {
      setMentionLoading(false);
    }
    if (mentionCrawledContextRef.current !== mentionContextKey) {
      mentionCrawledContextRef.current = null;
    }
    setMentionCrawledSucceededKey((prev) => (prev === mentionContextKey ? prev : null));
    setMentionTreeState((prev) =>
      prev.contextKey === mentionContextKey
        ? prev
        : { contextKey: mentionContextKey, map: EMPTY_MENTION_TREE_MAP }
    );
  }, [mentionContextKey]);

  useEffect(() => {
    return () => {
      mentionAbortRef.current?.controller.abort();
    };
  }, []);

  const handleTreeEntriesLoaded = useCallback(
    (
      loadedChatId: string,
      loadedDirectory: string | undefined,
      relativePath: string,
      entries: readonly ChatWorkspaceTreeEntry[]
    ) => {
      const baseKey = `${loadedChatId}\u0000${loadedDirectory ?? ''}`;
      if (baseKey !== mentionBaseContextLatestRef.current) return;
      const effectiveKey = `${baseKey}\u0000${mentionRefreshTokenLatestRef.current}`;
      setMentionTreeState((prev) => {
        const base = prev.contextKey === effectiveKey ? prev.map : EMPTY_MENTION_TREE_MAP;
        const next = new Map(base);
        next.set(relativePath, entries);
        return { contextKey: effectiveKey, map: next };
      });
    },
    []
  );

  const ensureMentionCandidates = useCallback(async () => {
    const targetChatId = data.chat.chatId;
    const targetDirectory = data.chat.directory;
    if (targetDirectory === undefined || !isWorkspaceUuid(targetChatId)) return;
    const ctxKey = `${targetChatId}\u0000${targetDirectory}\u0000${mentionRefreshToken}`;
    if (mentionCrawledContextRef.current === ctxKey) return;
    const active = mentionAbortRef.current;
    if (active !== null) {
      if (active.ctxKey === ctxKey) return;
      // Child ChatComposer effects run before parent effects on /cd or refresh; abort stale context immediately.
      active.controller.abort();
      mentionAbortRef.current = null;
      mentionCrawledContextRef.current = null;
    }

    const seq = ++mentionSeqRef.current;
    const controller = new AbortController();
    mentionAbortRef.current = { ctxKey, controller };
    setMentionLoading(true);

    try {
      const currentTreeMap =
        mentionTreeStateRef.current.contextKey === ctxKey
          ? mentionTreeStateRef.current.map
          : EMPTY_MENTION_TREE_MAP;
      let rootFetchSucceeded = currentTreeMap.has('');
      await collectWorkspaceMentionTree({
        fetchTree: async (dirPath, signal) => {
          const result = await chatApi.getChatWorkspaceTree(targetChatId, dirPath, signal);
          if (result.chatId === targetChatId && result.status === 'ready') {
            if (dirPath === '') rootFetchSucceeded = true;
            return result.entries;
          }
          return [];
        },
        signal: controller.signal,
        ...(currentTreeMap.size === 0 ? {} : { existing: currentTreeMap }),
        onUpdate: (map) => {
          if (
            controller.signal.aborted ||
            seq !== mentionSeqRef.current ||
            ctxKey !== mentionContextLatestRef.current
          ) {
            return;
          }
          setMentionTreeState({ contextKey: ctxKey, map });
        }
      });
      if (
        !controller.signal.aborted &&
        seq === mentionSeqRef.current &&
        ctxKey === mentionContextLatestRef.current
      ) {
        mentionCrawledContextRef.current = ctxKey;
        if (rootFetchSucceeded) {
          setMentionCrawledSucceededKey(ctxKey);
        }
      }
    } catch {
      // Fail silently on mention pre-index, and mark this context cycle attempted so
      // tree errors cannot re-trigger an unbounded retry loop.
      if (
        !controller.signal.aborted &&
        seq === mentionSeqRef.current &&
        ctxKey === mentionContextLatestRef.current
      ) {
        mentionCrawledContextRef.current = ctxKey;
      }
    } finally {
      if (mentionAbortRef.current?.controller === controller) {
        mentionAbortRef.current = null;
      }
      if (seq === mentionSeqRef.current && ctxKey === mentionContextLatestRef.current) {
        setMentionLoading(false);
      }
    }
  }, [data.chat.chatId, data.chat.directory, mentionRefreshToken]);

  const mentionCandidates: readonly WorkspaceMentionCandidate[] | undefined = useMemo(() => {
    if (data.chat.directory === undefined) return undefined;
    const activeMap =
      mentionTreeState.contextKey === mentionContextKey
        ? mentionTreeState.map
        : EMPTY_MENTION_TREE_MAP;
    return mergeWorkspaceMentionCandidates(
      effectiveWorkspaceSummary?.git?.changedFiles ?? [],
      activeMap
    );
  }, [
    data.chat.directory,
    effectiveWorkspaceSummary?.git?.changedFiles,
    mentionContextKey,
    mentionTreeState
  ]);

  const workspaceFileIndex = useMemo(() => {
    if (data.chat.directory === undefined || mentionCandidates === undefined) {
      return undefined;
    }
    const activeMap =
      mentionTreeState.contextKey === mentionContextKey
        ? mentionTreeState.map
        : EMPTY_MENTION_TREE_MAP;
    const indexedComplete =
      mentionCrawledSucceededKey === mentionContextKey && activeMap.has('');
    return buildWorkspaceFileIndex(mentionCandidates, data.chat.directory, indexedComplete);
  }, [
    data.chat.directory,
    mentionCandidates,
    mentionContextKey,
    mentionCrawledSucceededKey,
    mentionTreeState
  ]);

  const hasPendingAssistantFileCandidate = useMemo(() => {
    if (data.chat.directory === undefined) return false;
    return timeline.turns.some(
      (turn) =>
        turn.assistant !== null &&
        turn.assistant.text !== '' &&
        hasPendingWorkspaceFileCandidate(turn.assistant.text, data.chat.directory)
    );
  }, [data.chat.directory, timeline.turns]);

  useEffect(() => {
    if (
      data.chat.directory !== undefined &&
      effectiveWorkspaceSummary?.status === 'ready' &&
      effectiveWorkspaceSummary.projectContextAuthorized !== false &&
      hasPendingAssistantFileCandidate
    ) {
      void ensureMentionCandidates();
    }
  }, [
    data.chat.directory,
    effectiveWorkspaceSummary?.projectContextAuthorized,
    effectiveWorkspaceSummary?.status,
    ensureMentionCandidates,
    hasPendingAssistantFileCandidate
  ]);

  const handleRefreshWorkspace = useCallback(() => {
    mentionCrawledContextRef.current = null;
    setMentionCrawledSucceededKey(null);
    void fetchWorkspaceSummary();
    setWorkspaceRefreshToken((count) => count + 1);
    setMentionRefreshToken((count) => count + 1);
  }, [fetchWorkspaceSummary]);

  const closeWorkspaceDrawer = useCallback((restoreFocus = false) => {
    if (restoreFocus) pendingFocusRestoreRef.current = 'workspace';
    setWorkspaceDrawerOpen(false);
  }, []);

  const openWorkspacePanelTab = useCallback((tab: WorkspaceDrawerTab) => {
    setWorkspaceFileTarget(null);
    setWorkspaceTab(tab);
    setWorkspaceDrawerOpen(true);
  }, []);

  const openTurnDiffInDrawer = useCallback(
    (request: TurnDiffReviewRequest) => {
      setTurnDiffReview(request);
      openWorkspacePanelTab('diff');
    },
    [openWorkspacePanelTab]
  );

  const latestTurnDiffRequest = useMemo<TurnDiffReviewRequest | null>(() => {
    for (let index = timeline.turns.length - 1; index >= 0; index -= 1) {
      const turn = timeline.turns[index];
      const assistant = turn?.assistant;
      if (
        assistant !== undefined &&
        assistant !== null &&
        assistant.terminalOutcome !== null &&
        assistant.turnChangesSummary !== null &&
        assistant.turnChangesSummary.fileCount > 0
      ) {
        return {
          chatId: data.chat.chatId,
          executionId: assistant.executionId,
          turnNumber: index + 1,
          summary: assistant.turnChangesSummary,
          workspaceDirectoryChanged:
            data.chat.directory === undefined ||
            hasLaterSuccessfulDirectoryChange(timeline.turns, index)
        };
      }
    }
    return null;
  }, [data.chat.chatId, data.chat.directory, timeline.turns]);

  const gitDirtyCount = effectiveWorkspaceSummary?.git?.statusAvailable
    ? effectiveWorkspaceSummary.git.dirtySummary.total
    : 0;

  const toggleTurnDiffPanel = () => {
    if (
      workspaceDrawerOpen &&
      (workspaceTab === 'diff' || workspaceTab === 'git') &&
      workspaceFileTarget === null
    ) {
      closeWorkspaceDrawer(false);
      return;
    }
    setWorkspaceFileTarget(null);
    setWorkspaceTab('diff');
    setWorkspaceDrawerOpen(true);
    if (
      gitDirtyCount === 0 &&
      turnDiffReview === null &&
      latestTurnDiffRequest !== null
    ) {
      setTurnDiffReview(latestTurnDiffRequest);
    }
  };

  const toggleWideRightPanel = () => {
    if (onRightPanelWidthChange === undefined) return;
    const max = rightPanelMaxWidth ?? RIGHT_PANEL_WIDTH_MAX;
    const wideTarget = Math.min(RIGHT_PANEL_WIDTH_WIDE, max);
    if (wideTarget <= RIGHT_PANEL_WIDTH_DEFAULT) return;
    const current = rightPanelWidth ?? RIGHT_PANEL_WIDTH_DEFAULT;
    const wideThreshold = Math.min(520, wideTarget);
    if (current >= wideThreshold) {
      onRightPanelWidthChange(
        standardRightPanelWidthRef.current ?? RIGHT_PANEL_WIDTH_DEFAULT
      );
      return;
    }
    standardRightPanelWidthRef.current = current;
    onRightPanelWidthChange(wideTarget);
  };

  const exportConversationMarkdown = () => {
    const lines: string[] = [
      `# ${data.chat.title}`,
      '',
      `- 导出时间：${new Date().toISOString()}`,
      `- 智能体：${role?.name ?? '未识别角色'}`,
      `- 目录：${data.chat.directory ?? '日常对话（未绑定目录）'}`,
      ''
    ];
    const shellExport = placeShellCommands(
      timeline.turns,
      visibleRecords,
      data.chat.chatId
    );
    const pushShellCommand = (entry: ShellCommandEntry) => {
      const output = [entry.stdout, entry.stderr].filter((part) => part !== '').join('\n');
      lines.push(
        `## 本机命令 · ! ${entry.command}`,
        '',
        `- 状态：${entry.timedOut ? '已超时' : `退出码 ${entry.exitCode ?? '未知'}`}`,
        `- 耗时：${entry.durationMs} ms`,
        ...(entry.truncated ? ['- 输出：已截断'] : []),
        '',
        '```',
        output === '' ? '（无输出）' : output,
        '```',
        ''
      );
    };
    timeline.turns.forEach((turn, index) => {
      for (const entry of shellExport.beforeInput.get(turn.input.inputId) ?? []) {
        pushShellCommand(entry);
      }
      lines.push(
        `## 第 ${index + 1} 轮`,
        '',
        '### 用户',
        '',
        formatShareMessageForMarkdownExport(turn.input.text),
        ''
      );
      const refs = turn.input.projectRefs ?? [];
      if (refs.length > 0) {
        lines.push('引用文件：');
        for (const ref of refs) {
          const suffix =
            ref.lineStart === undefined
              ? ''
              : ref.lineEnd === undefined || ref.lineEnd === ref.lineStart
                ? `:${ref.lineStart}`
                : `:${ref.lineStart}-${ref.lineEnd}`;
          lines.push(`- \`${ref.relativePath}${suffix}\``);
        }
        lines.push('');
      }
      const assistant = turn.assistant;
      if (assistant !== null && assistant !== undefined && assistant.text.trim() !== '') {
        lines.push(`### ${role?.name ?? '智能体'}`, '', assistant.text.trim(), '');
      }
    });
    for (const entry of shellExport.trailing) {
      pushShellCommand(entry);
    }
    const safeTitle = data.chat.title.replace(/[/\\:*?"<>|]/g, '_').trim();
    const filename = `${safeTitle === '' ? `chat-${data.chat.chatId.slice(0, 8)}` : safeTitle}.md`;
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const insertPathFromDrawer = useCallback(
    (relativePath: string) => {
      const currentSummary = effectiveWorkspaceSummaryRef.current;
      if (
        currentSummary === null ||
        currentSummary.status !== 'ready' ||
        currentSummary.chatId !== workspaceLatestContextRef.current.chatId
      ) {
        return;
      }
      const targetChatId = currentSummary.chatId;
      const currentText = loadChatDraft(targetChatId).text;
      const nextText = appendWorkspacePathToDraft(currentText, relativePath);
      const floor = getPendingSubmission(targetChatId)?.draftRevision ?? 0;
      const stored = updateChatDraft(targetChatId, nextText, undefined, floor);
      draftRevisionRef.current = stored.revision;
      setDraft(nextText);
      setDraftUnsaved(!isChatDraftPersisted(targetChatId));
      if (sendError) setSendError(null);
      composerTextareaRef.current?.focus();
    },
    [sendError]
  );

  const addProjectRefFromDrawer = useCallback(
    (relativePath: string) => {
      const currentSummary = effectiveWorkspaceSummaryRef.current;
      if (
        currentSummary === null ||
        currentSummary.status !== 'ready' ||
        !currentSummary.projectContextAuthorized ||
        currentSummary.chatId !== workspaceLatestContextRef.current.chatId
      ) {
        return;
      }
      const targetChatId = currentSummary.chatId;
      const current = loadChatDraft(targetChatId);
      if (current.projectRefs.length >= 20) return;
      if (
        current.projectRefs.some(
          (ref) =>
            ref.relativePath === relativePath &&
            ref.lineStart === undefined &&
            ref.lineEnd === undefined
        )
      ) {
        return;
      }
      const nextRefs: readonly ChatProjectRef[] = [
        ...current.projectRefs,
        { relativePath }
      ];
      const floor = getPendingSubmission(targetChatId)?.draftRevision ?? 0;
      const stored = updateChatDraft(
        targetChatId,
        current.text,
        nextRefs,
        floor
      );
      draftRevisionRef.current = stored.revision;
      setDraftRefs(nextRefs);
      setDraftUnsaved(!isChatDraftPersisted(targetChatId));
      if (sendError) setSendError(null);
    },
    [sendError]
  );
  const unknown = currentState === 'unknown' || timeline.hasUnknown;
  const archived = data.chat.status === 'archived';
  const activeTurn =
    data.chat.status === 'active' &&
    data.chat.currentInputId !== undefined &&
    !data.chat.queuePaused;
  const pendingQueueInputs = useMemo(
    () =>
      [...data.inputs]
        .filter((input) => input.status === 'pending')
        .sort((left, right) => left.queueOrder - right.queueOrder),
    [data.inputs]
  );
  const sentHistory = useMemo(() => {
    const messages = [...data.inputs]
      .filter(
        (input) =>
          input.kind === 'message' &&
          input.status !== 'withdrawn' &&
          input.text.trim() !== ''
      )
      .sort((left, right) => left.queueOrder - right.queueOrder);
    const deduped: string[] = [];
    for (const input of messages) {
      const historyEntry = formatShareHistoryEntry(input.text);
      if (historyEntry === null) continue;
      const previous = deduped.at(-1);
      if (previous === historyEntry) continue;
      deduped.push(historyEntry);
    }
    return deduped.slice(-50);
  }, [data.inputs]);
  const composerRoleEligibility = useMemo(
    () => roleSwitchEligibility(data.chat, role, roles, configs, data.inputs),
    [configs, data.chat, data.inputs, role, roles]
  );
  const composerRoleEligibilityReason =
    roleSwitchIntent !== null
      ? roleSwitchBusy
        ? '正在更换智能体，请稍候…'
        : '已有更换智能体操作待核对，请先核对或重放原操作。'
      : composerRoleEligibility.reason;
  const selectedPriority = data.inputs.some((input) => input.priority === true);
  const contextRestartCandidate = useMemo(
    () =>
      findContextRestartCandidate(data.chat, data.inputs, data.records, {
        loaded: !data.loading && data.streamState !== 'error',
        readError: data.streamState === 'error'
      }),
    [data.chat, data.inputs, data.records, data.loading, data.streamState]
  );
  const contextRestartResumeBlockReason = useMemo(
    () =>
      contextRestartResumeBlock(
        data.chat,
        data.inputs,
        data.records,
        contextRestartCandidate,
        contextRestartIntent !== null
      ),
    [data.chat, data.inputs, data.records, contextRestartCandidate, contextRestartIntent]
  );

  useEffect(() => {
    for (const intent of getApprovalReplyIntents(data.chat.chatId)) {
      const status = approvalStatusFor(
        data.records,
        intent.executionId,
        intent.requestId
      );
      if (status === 'replied' || status === 'rejected') {
        clearApprovalReplyIntent(
          data.chat.chatId,
          intent.executionId,
          intent.requestId,
          intent.operationId
        );
      }
    }
  }, [approvalIntentVersion, data.chat.chatId, data.records]);

  useEffect(() => {
    const intent = getLocalCommandIntent(chat.chatId);
    if (intent === null || intent.phase !== 'unknown') return;
    const found = findLocalCommandRecord(data.records, intent);
    if (found.status === 'one') {
      settleLocalCommandFromRecord(intent, found.record);
    }
  }, [chat.chatId, data.records]);

  useEffect(() => {
    const owner = approvalFocusRef.current;
    if (owner === null) return;
    if (owner.chatId !== data.chat.chatId) {
      approvalFocusRef.current = null;
      return;
    }
    const active = document.activeElement;
    const ownsFocus =
      active === owner.element ||
      (!owner.element.isConnected &&
        (active === document.body || active === null));
    if (!ownsFocus) {
      approvalFocusRef.current = null;
      return;
    }
    const current =
      data.chat.currentInputId === owner.inputId &&
      data.chat.currentExecutionId === owner.executionId;
    const root = workspaceRef.current;
    const status = current
      ? [...(root?.querySelectorAll<HTMLElement>('[data-approval-status]') ?? [])].find(
          (element) => element.dataset.approvalStatus === owner.key
        )
      : undefined;
    approvalFocusRef.current = null;
    if (status !== undefined) {
      programmaticFocusRef.current = status;
      status.focus();
      return;
    }
    focusApprovalFallback(root ?? null);
  }, [
    approvalIntentVersion,
    data.chat.chatId,
    data.chat.currentExecutionId,
    data.chat.currentInputId
  ]);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const card = target.closest<HTMLElement>('[data-approval-card]');
      if (card !== null) {
        focusedApprovalNodeRef.current = target;
        focusedApprovalTurnRef.current = target.closest('.turn-group');
        return;
      }
      // Removing the focused node can move focus to body before the effect sees
      // the disconnect. Keep the old node for that one fallback pass; a real
      // control outside the card still revokes ownership immediately.
      if (
        (target === document.body || target === document.documentElement) &&
        focusedApprovalNodeRef.current !== null
      ) {
        return;
      }
      focusedApprovalNodeRef.current = null;
      focusedApprovalTurnRef.current = null;
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, []);

  useEffect(() => {
    const node = focusedApprovalNodeRef.current;
    const root = workspaceRef.current;
    if (node === null || root === null) return;
    const active = document.activeElement;
    if (node.isConnected) {
      if (active === node || node.contains(active)) return;
      if (active !== document.body && active !== null) {
        focusedApprovalNodeRef.current = null;
        focusedApprovalTurnRef.current = null;
      }
      return;
    }
    if (active !== document.body && active !== null) {
      focusedApprovalNodeRef.current = null;
      focusedApprovalTurnRef.current = null;
      return;
    }
    const turn = focusedApprovalTurnRef.current;
    const wasStatus = node.hasAttribute('data-approval-status');
    focusedApprovalNodeRef.current = null;
    focusedApprovalTurnRef.current = null;
    if (!wasStatus && data.chat.currentExecutionId !== undefined) {
      const prefix = `${data.chat.chatId}:${data.chat.currentExecutionId}:`;
      const primary = turn?.querySelector<HTMLElement>('[data-approval-primary="true"]');
      if (
        primary !== null &&
        primary !== undefined &&
        primary.dataset.approvalCard?.startsWith(prefix)
      ) {
        programmaticFocusRef.current = primary;
        primary.focus();
        return;
      }
    }
    focusApprovalFallback(root);
  }, [
    approvalIntentVersion,
    data.chat.currentExecutionId,
    data.chat.currentInputId,
    data.records
  ]);

  useEffect(() => {
    approvalFocusRef.current = null;
    focusedApprovalNodeRef.current = null;
    focusedApprovalTurnRef.current = null;
  }, [data.chat.chatId]);
  const priorityCancellations = useMemo(() => {
    const cancelled = new Map<string, string>();
    for (const record of data.records) {
      if (record.kind !== 'queue.priority_cancelled') continue;
      const reason =
        typeof record.data.reasonCode === 'string' ? record.data.reasonCode : '';
      const ids = [
        ...(typeof record.data.inputId === 'string' ? [record.data.inputId] : []),
        ...(Array.isArray(record.data.inputIds)
          ? record.data.inputIds.filter(
              (value): value is string => typeof value === 'string'
            )
          : [])
      ];
      for (const id of ids) cancelled.set(id, reason);
    }
    return cancelled;
  }, [data.records]);
  const priorityNoticeInput =
    priorityNoticeFor === null
      ? undefined
      : data.inputs.find((input) => input.inputId === priorityNoticeFor.inputId);
  const priorityNoticeVisible =
    priorityNotice !== null &&
    priorityNoticeFor !== null &&
    data.chat.currentInputId === priorityNoticeFor.expectedCurrentInputId &&
    !priorityNoticeSuperseded(
      data.records,
      priorityNoticeFor.inputId,
      priorityNoticeFor.operationId
    ) &&
    (priorityNoticeInput === undefined
      ? !priorityCancellations.has(priorityNoticeFor.inputId)
      : priorityNoticeInput.priority === true);

  useEffect(() => {
    const onPointer = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && menuOpen) {
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [menuOpen]);

  useEffect(() => {
    const mode = rolePickerOpenModeRef.current;
    if (mode === null) return;
    if (
      settingsOpen ||
      (mode === 'menu' && !menuOpen) ||
      (mode === 'retry' && menuOpen)
    ) {
      cancelRolePickerOpen();
    }
  }, [menuOpen, settingsOpen, cancelRolePickerOpen]);

  useEffect(
    () => () => {
      rolePickerOpenModeRef.current = null;
      rolePickerOpenSeqRef.current += 1;
      rolePickerOpenCleanupRef.current?.();
      rolePickerOpenCleanupRef.current = null;
    },
    [chat.chatId]
  );

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled)'
      ) ?? [])
    ];
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      setMenuOpen(false);
      menuTriggerRef.current?.focus();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(current + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(current - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      setMenuOpen(false);
    }
  };

  useEffect(() => {
    const stored = loadChatDraft(chat.chatId);
    const normalized = stored.attachments.map((attachment) =>
      attachment.status === 'uploading'
        ? { ...attachment, status: 'unknown' as const }
        : attachment
    );
    if (normalized.some((attachment, index) => attachment !== stored.attachments[index])) {
      updateChatDraft(
        chat.chatId,
        stored.text,
        stored.projectRefs,
        getPendingSubmission(chat.chatId)?.draftRevision ?? 0,
        normalized
      );
    }
    for (const attachment of normalized) {
      if (attachment.status === 'ready') {
        void deleteAttachmentBlob(chat.chatId, attachment.clientUploadId);
      }
    }
    const current = loadChatDraft(chat.chatId);
    draftRevisionRef.current = current.revision;
    setDraft(current.text);
    setDraftRefs(current.projectRefs);
    setDraftAttachments(current.attachments);
    setDraftActiveSkill(current.activeSkill ?? null);
    setDraftPastedBlocks(current.pastedBlocks ?? []);
    setQuotedText(current.quotedText);
    setDraftUnsaved(
      isChatDraftEdited(chat.chatId) && !isChatDraftPersisted(chat.chatId)
    );
    setSendError(null);
    setStopNotice(null);
    setActionError(null);
    setCompactionError(null);
    permissionUpdateSeqRef.current += 1;
    permissionBusyRef.current = false;
    setPermissionBusy(false);
    compactingRef.current = false;
    setCompacting(false);
    setPriorityNotice(null);
    setPriorityNoticeFor(null);
    setPriorityError(null);
    setLocalCommandNotice(null);
    setLocalCommandCheck(null);
    setLocalCommandRecords([]);
    setLocalCommandBusy(false);
    setCheckingLocalCommand(false);
    localCommandBusyRef.current = false;
    localCommandFocusRef.current = null;
  }, [chat.chatId]);

  useEffect(() => {
    let alive = true;
    setProjectContext(null);
    void chatApi
      .getProjectContext(chat.chatId)
      .then((context) => {
        if (alive) setProjectContext(context);
      })
      .catch(() => {
        if (alive) setProjectContext(null);
      });
    return () => {
      alive = false;
    };
  }, [chat.chatId, chat.directory]);

  useEffect(() => {
    const phase = priorityIntent?.phase;
    if (
      phase !== 'admitted' &&
      phase !== 'submit_unknown' &&
      phase !== 'control_unknown'
    ) {
      return;
    }
    const owner = focusOwnerRef.current;
    if (owner === null || owner.operationId !== priorityIntent?.operationId) return;
    const active = document.activeElement;
    const ownsFocus =
      active === owner.element ||
      (!owner.element.isConnected && active === document.body);
    if (!ownsFocus) return;
    const root = workspaceRef.current;
    const action = root?.querySelector<HTMLButtonElement>(
      '.notice--priority .quiet-button'
    );
    if (action === null || action === undefined) return;
    focusOwnerRef.current = { operationId: owner.operationId, element: action };
    programmaticFocusRef.current = action;
    action.focus();
  }, [priorityIntent?.phase, priorityIntent?.operationId]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const owner = focusOwnerRef.current;
      if (owner === null) return;
      const target = event.target;
      const priorityAction =
        target instanceof Element
          ? target.closest<HTMLElement>('.notice--priority button')
          : null;
      if (priorityAction !== null) {
        focusOwnerRef.current = {
          operationId: owner.operationId,
          element: priorityAction
        };
        return;
      }
      if (
        target instanceof Node &&
        owner.element.contains(target) &&
        !owner.element.classList.contains('composer__stop')
      ) {
        return;
      }
      focusOwnerRef.current = null;
    };
    const onFocusIn = (event: FocusEvent) => {
      const owner = focusOwnerRef.current;
      if (owner === null) return;
      const target = event.target;
      if (programmaticFocusRef.current === target) {
        programmaticFocusRef.current = null;
        return;
      }
      if (target !== owner.element) focusOwnerRef.current = null;
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, []);

  useEffect(() => {
    if (priorityIntent === null) focusOwnerRef.current = null;
  }, [priorityIntent]);

  useEffect(() => {
    if (directorySuggestionContextRef.current === directorySuggestionContext) return;
    directorySuggestionContextRef.current = directorySuggestionContext;
    directorySuggestionEpochRef.current += 1;
    directorySuggestionRequestRef.current?.abort();
    directorySuggestionRequestRef.current = null;
    setDirectorySuggestions([]);
    setDirectorySuggestionsState('idle');
  }, [directorySuggestionContext]);

  useEffect(() => {
    return () => {
      directorySuggestionRequestRef.current?.abort();
    };
  }, []);

  const requestDirectorySuggestions = useCallback(async () => {
    const controller = new AbortController();
    directorySuggestionRequestRef.current?.abort();
    directorySuggestionRequestRef.current = controller;
    const epoch = ++directorySuggestionEpochRef.current;
    const context = directorySuggestionContextRef.current;
    setDirectorySuggestions([]);
    setDirectorySuggestionsState('loading');
    try {
      const result = await chatApi.getDirectorySuggestions(chat.chatId, controller.signal);
      if (
        controller.signal.aborted ||
        epoch !== directorySuggestionEpochRef.current ||
        context !== directorySuggestionContextRef.current ||
        result.chatId !== chat.chatId ||
        result.scope !== 'authorized-roots'
      ) {
        return;
      }
      setDirectorySuggestions(result.suggestions);
      setDirectorySuggestionsState('ready');
    } catch {
      if (
        controller.signal.aborted ||
        epoch !== directorySuggestionEpochRef.current ||
        context !== directorySuggestionContextRef.current
      ) {
        return;
      }
      setDirectorySuggestions([]);
      setDirectorySuggestionsState('error');
    }
  }, [chat.chatId]);

  const closeDirectorySuggestions = useCallback(() => {
    directorySuggestionEpochRef.current += 1;
    directorySuggestionRequestRef.current?.abort();
    directorySuggestionRequestRef.current = null;
    setDirectorySuggestions([]);
    setDirectorySuggestionsState('idle');
  }, []);

  useEffect(() => {
    return subscribeChatDraft((changedChatId) => {
      if (changedChatId !== chat.chatId) return;
      const stored = loadChatDraft(changedChatId);
      draftRevisionRef.current = stored.revision;
      setDraft(stored.text);
      setDraftRefs(stored.projectRefs);
      setDraftAttachments(stored.attachments);
      setDraftActiveSkill(stored.activeSkill ?? null);
      setDraftPastedBlocks(stored.pastedBlocks ?? []);
      setQuotedText(stored.quotedText);
      setDraftUnsaved(
        isChatDraftEdited(changedChatId) && !isChatDraftPersisted(changedChatId)
      );
    });
  }, [chat.chatId]);

  useEffect(() => {
    const previous = previousPendingRef.current;
    previousPendingRef.current = pendingSubmission;
    if (previous === null || pendingSubmission !== null) return;
    const stored = loadChatDraft(chat.chatId);
    draftRevisionRef.current = stored.revision;
    setDraft(stored.text);
    setDraftRefs(stored.projectRefs);
    setDraftAttachments(stored.attachments);
    setDraftActiveSkill(stored.activeSkill ?? null);
    setDraftPastedBlocks(stored.pastedBlocks ?? []);
    setQuotedText(stored.quotedText);
    void data.refresh().catch(() => undefined);
  }, [chat.chatId, data.refresh, pendingSubmission]);

  const updateDraft = (value: string) => {
    const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
    const stored = updateChatDraft(chat.chatId, value, undefined, floor);
    draftRevisionRef.current = stored.revision;
    setDraft(value);
    setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
    if (sendError) setSendError(null);
  };

  const updateActiveSkill = (nextSkill: string | null) => {
    const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
    const current = loadChatDraft(chat.chatId);
    const stored = updateChatDraft(
      chat.chatId,
      current.text,
      undefined,
      floor,
      undefined,
      nextSkill
    );
    draftRevisionRef.current = stored.revision;
    setDraftActiveSkill(stored.activeSkill ?? null);
    setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
    if (sendError) setSendError(null);
  };

  const updateProjectRefs = (refs: readonly ChatProjectRef[]) => {
    const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
    const current = loadChatDraft(chat.chatId);
    const stored = updateChatDraft(chat.chatId, current.text, refs, floor);
    draftRevisionRef.current = stored.revision;
    setDraftRefs(refs);
    setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
    if (sendError) setSendError(null);
  };

  const updateQuotedText = (text: string | undefined) => {
    const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
    const current = loadChatDraft(chat.chatId);
    const stored = updateChatDraft(
      chat.chatId,
      current.text,
      current.projectRefs,
      floor,
      current.attachments,
      undefined,
      current.pastedBlocks ?? [],
      text ?? null
    );
    draftRevisionRef.current = stored.revision;
    setQuotedText(stored.quotedText);
    setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
    if (sendError) setSendError(null);
  };

  const updatePastedBlocks = (blocks: readonly ChatPastedTextBlock[]) => {
    const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
    const current = loadChatDraft(chat.chatId);
    const stored = updateChatDraft(
      chat.chatId,
      current.text,
      current.projectRefs,
      floor,
      current.attachments,
      undefined,
      blocks
    );
    draftRevisionRef.current = stored.revision;
    setDraftPastedBlocks(stored.pastedBlocks ?? []);
    setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
    if (sendError) setSendError(null);
  };

  const storeDraftAttachments = (
    targetChatId: string,
    next: readonly ChatDraftAttachment[]
  ) => {
    const current = loadChatDraft(targetChatId);
    const floor = getPendingSubmission(targetChatId)?.draftRevision ?? 0;
    const stored = updateChatDraft(
      targetChatId,
      current.text,
      current.projectRefs,
      floor,
      next
    );
    if (targetChatId !== chat.chatId) return;
    draftRevisionRef.current = stored.revision;
    setDraftAttachments(next);
    setDraftUnsaved(!isChatDraftPersisted(targetChatId));
  };

  const addProjectRefRange = useCallback(
    (target: WorkspaceFileTarget) => {
      const current = loadChatDraft(chat.chatId);
      if (current.projectRefs.length >= 20) return;
      if (
        current.projectRefs.some(
          (ref) =>
            ref.relativePath === target.relativePath &&
            ref.lineStart === target.lineStart &&
            ref.lineEnd === target.lineEnd
        )
      ) {
        return;
      }
      const nextRefs: readonly ChatProjectRef[] = [
        ...current.projectRefs,
        {
          relativePath: target.relativePath,
          ...(target.lineStart === undefined
            ? {}
            : { lineStart: target.lineStart, lineEnd: target.lineEnd })
        }
      ];
      const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
      const stored = updateChatDraft(chat.chatId, current.text, nextRefs, floor);
      draftRevisionRef.current = stored.revision;
      setDraftRefs(stored.projectRefs);
      setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
      window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [chat.chatId, composerTextareaRef]
  );

  const blobSha256 = async (blob: Blob): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  };

  const uploadAttachment = async (
    targetChatId: string,
    clientUploadId: string,
    filename: string,
    blob: Blob,
    sha256: string
  ) => {
    try {
      const receipt = await chatApi.uploadAttachment(targetChatId, {
        clientUploadId,
        filename,
        blob
      });
      if (
        receipt.chatId !== targetChatId ||
        receipt.clientUploadId !== clientUploadId ||
        typeof receipt.attachmentId !== 'string' ||
        receipt.attachmentId === '' ||
        receipt.sizeBytes !== blob.size ||
        receipt.sha256 !== sha256
      ) {
        throw new Error('附件回执不属于本次上传或摘要不一致。');
      }
      const current = loadChatDraft(targetChatId).attachments;
      const currentEntry = current.find(
        (attachment) => attachment.clientUploadId === clientUploadId
      );
      if (currentEntry === undefined) {
        await deleteAttachmentBlob(targetChatId, clientUploadId);
        return;
      }
      if (currentEntry.status === 'ready') {
        // A duplicate confirmation never rewrites fields or the draft editId.
        return;
      }
      const next = current.map((attachment) =>
        attachment.clientUploadId === clientUploadId
          ? {
              ...attachment,
              status: 'ready' as const,
              attachmentId: receipt.attachmentId,
              sha256: receipt.sha256,
              error: undefined
            }
          : attachment
      );
      storeDraftAttachments(targetChatId, next);
      if (!currentEntry.contentType.startsWith('image/')) {
        await deleteAttachmentBlob(targetChatId, clientUploadId);
      }
      if (targetChatId === chat.chatId) setSendError(null);
    } catch (error) {
      const current = loadChatDraft(targetChatId).attachments;
      const currentEntry = current.find(
        (attachment) => attachment.clientUploadId === clientUploadId
      );
      if (currentEntry === undefined || currentEntry.status === 'ready') {
        return;
      }
      const next = current.map((attachment) =>
        attachment.clientUploadId === clientUploadId
          ? {
              ...attachment,
              status: 'unknown' as const,
              error: errorMessage(error)
            }
          : attachment
      );
      storeDraftAttachments(targetChatId, next);
      if (targetChatId === chat.chatId) {
        setSendError('附件暂存结果未确认；已保留原 uploadId，请核对或移除。');
      }
    }
  };

  const addFiles = async (files: readonly File[]) => {
    const current = loadChatDraft(chat.chatId).attachments;
    const available = 10 - current.length;
    const selected = files.slice(0, Math.max(0, available));
    if (selected.length < files.length) {
      setSendError('每条输入最多 10 个附件；多余文件未加入。');
    }
    const entries = selected.map((file) => {
      const clientUploadId = crypto.randomUUID();
      const lower = file.name.toLowerCase();
      const contentType =
        lower.endsWith('.png') && (file.type === '' || file.type === 'image/png')
          ? 'image/png'
          : lower.endsWith('.md')
            ? 'text/markdown; charset=utf-8'
            : lower.endsWith('.txt')
              ? 'text/plain; charset=utf-8'
              : file.type || 'application/octet-stream';
      return {
        file,
        attachment: {
          clientUploadId,
          filename: file.name,
          contentType,
          sizeBytes: file.size,
          status: 'uploading' as const
        } satisfies ChatDraftAttachment
      };
    });
    if (entries.length === 0) return;
    // Register the whole batch synchronously so Send cannot submit before the
    // browser has acknowledged that these selections exist.
    storeDraftAttachments(chat.chatId, [
      ...current,
      ...entries.map((entry) => entry.attachment)
    ]);
    for (const entry of entries) {
      if (
        !(await putAttachmentBlob(
          chat.chatId,
          entry.attachment.clientUploadId,
          entry.file
        ))
      ) {
        const latest = loadChatDraft(chat.chatId).attachments;
        if (
          !latest.some(
            (attachment) =>
              attachment.clientUploadId === entry.attachment.clientUploadId
          )
        ) {
          continue;
        }
        storeDraftAttachments(
          chat.chatId,
          latest.map((attachment) =>
            attachment.clientUploadId === entry.attachment.clientUploadId
              ? {
                  ...attachment,
                  status: 'local-error',
                  error: '浏览器未能保存原文件。'
                }
              : attachment
          )
        );
        setSendError('浏览器未能保存附件原字节；请检查存储空间或重新选择。');
        continue;
      }
      const latest = loadChatDraft(chat.chatId).attachments;
      if (
        !latest.some(
          (attachment) =>
            attachment.clientUploadId === entry.attachment.clientUploadId
        )
      ) {
        await deleteAttachmentBlob(
          chat.chatId,
          entry.attachment.clientUploadId
        );
        continue;
      }
      let sha256: string;
      try {
        sha256 = await blobSha256(entry.file);
      } catch {
        const afterFailure = loadChatDraft(chat.chatId).attachments;
        if (
          !afterFailure.some(
            (attachment) =>
              attachment.clientUploadId === entry.attachment.clientUploadId
          )
        ) {
          continue;
        }
        storeDraftAttachments(
          chat.chatId,
          afterFailure.map((attachment) =>
            attachment.clientUploadId === entry.attachment.clientUploadId
              ? {
                  ...attachment,
                  status: 'local-error',
                  error: '浏览器未能读取文件内容。'
                }
              : attachment
          )
        );
        continue;
      }
      const withDigest = loadChatDraft(chat.chatId).attachments;
      if (
        !withDigest.some(
          (attachment) =>
            attachment.clientUploadId === entry.attachment.clientUploadId
        )
      ) {
        continue;
      }
      storeDraftAttachments(
        chat.chatId,
        withDigest.map((attachment) =>
          attachment.clientUploadId === entry.attachment.clientUploadId
            ? { ...attachment, sha256 }
            : attachment
        )
      );
      if (!isChatDraftPersisted(chat.chatId)) {
        const afterPersistFailure = loadChatDraft(chat.chatId).attachments;
        if (
          afterPersistFailure.some(
            (attachment) =>
              attachment.clientUploadId === entry.attachment.clientUploadId
          )
        ) {
          storeDraftAttachments(
            chat.chatId,
            afterPersistFailure.map((attachment) =>
              attachment.clientUploadId === entry.attachment.clientUploadId
                ? {
                    ...attachment,
                    status: 'local-error',
                    error: '浏览器未能保存附件摘要。'
                  }
                : attachment
            )
          );
        }
        setSendError('浏览器未能保存附件摘要；未上传该文件，请释放存储空间后重试。');
        continue;
      }
      void uploadAttachment(
        chat.chatId,
        entry.attachment.clientUploadId,
        entry.file.name,
        entry.file,
        sha256
      );
    }
  };

  const removeAttachment = (clientUploadId: string) => {
    const next = loadChatDraft(chat.chatId).attachments.filter(
      (attachment) => attachment.clientUploadId !== clientUploadId
    );
    storeDraftAttachments(chat.chatId, next);
    void deleteAttachmentBlob(chat.chatId, clientUploadId);
  };

  const checkAttachment = async (attachment: ChatDraftAttachment) => {
    const selected = loadChatDraft(chat.chatId).attachments.find(
      (entry) => entry.clientUploadId === attachment.clientUploadId
    );
    if (selected === undefined) return;
    const expectedSha = selected.sha256;
    if (expectedSha === undefined) {
      setSendError('缺少附件原始摘要，无法核对；请继续上传以重新计算。');
      return;
    }
    try {
      const receipt = await chatApi.getAttachment(chat.chatId, attachment.clientUploadId);
      if (
        receipt.chatId !== chat.chatId ||
        receipt.clientUploadId !== attachment.clientUploadId ||
        typeof receipt.attachmentId !== 'string' ||
        receipt.attachmentId === '' ||
        receipt.sizeBytes !== selected.sizeBytes ||
        receipt.sha256 !== expectedSha
      ) {
        throw new Error('附件回执不属于本次上传。');
      }
      const current = loadChatDraft(chat.chatId).attachments;
      const currentEntry = current.find(
        (entry) => entry.clientUploadId === attachment.clientUploadId
      );
      if (currentEntry === undefined) return;
      if (currentEntry.status === 'ready') {
        // A duplicate confirmation never rewrites fields or the draft editId.
        return;
      }
      storeDraftAttachments(
        chat.chatId,
        current.map((entry) =>
          entry.clientUploadId === attachment.clientUploadId
            ? {
                ...entry,
                status: 'ready' as const,
                attachmentId: receipt.attachmentId,
                sha256: receipt.sha256,
                error: undefined
              }
            : entry
        )
      );
      if (!selected.contentType.startsWith('image/')) {
        await deleteAttachmentBlob(chat.chatId, attachment.clientUploadId);
      }
    } catch (error) {
      const current = loadChatDraft(chat.chatId).attachments;
      const currentEntry = current.find(
        (entry) => entry.clientUploadId === attachment.clientUploadId
      );
      if (currentEntry === undefined || currentEntry.status === 'ready') return;
      setSendError(`附件核对失败：${errorMessage(error)}。未自动重传。`);
    }
  };

  const retryAttachment = async (attachment: ChatDraftAttachment) => {
    const blob = await getAttachmentBlob(chat.chatId, attachment.clientUploadId);
    const current = loadChatDraft(chat.chatId).attachments;
    const latest = current.find(
      (entry) => entry.clientUploadId === attachment.clientUploadId
    );
    if (!isRetryableAttachment(latest)) return;
    if (blob === undefined) {
      setSendError('浏览器已没有该附件的原字节；请移除后重新选择。');
      return;
    }
    let sha256 = latest.sha256;
    if (sha256 === undefined) {
      try {
        sha256 = await blobSha256(blob);
      } catch {
        const afterFailure = loadChatDraft(chat.chatId).attachments;
        const failed = afterFailure.find(
          (entry) => entry.clientUploadId === attachment.clientUploadId
        );
        if (!isRetryableAttachment(failed)) return;
        storeDraftAttachments(
          chat.chatId,
          afterFailure.map((entry) =>
            entry.clientUploadId === attachment.clientUploadId
              ? {
                  ...entry,
                  status: 'local-error',
                  error: '浏览器未能读取文件内容。'
                }
              : entry
          )
        );
        return;
      }
    }
    const beforeUpload = loadChatDraft(chat.chatId).attachments;
    const selected = beforeUpload.find(
      (entry) => entry.clientUploadId === attachment.clientUploadId
    );
    if (!isRetryableAttachment(selected)) return;
    storeDraftAttachments(
      chat.chatId,
      beforeUpload.map((entry) =>
        entry.clientUploadId === attachment.clientUploadId
          ? { ...entry, status: 'uploading', sha256, error: undefined }
          : entry
      )
    );
    if (!isChatDraftPersisted(chat.chatId)) {
      const afterPersistFailure = loadChatDraft(chat.chatId).attachments;
      if (
        afterPersistFailure.some(
          (entry) => entry.clientUploadId === attachment.clientUploadId
        )
      ) {
        storeDraftAttachments(
          chat.chatId,
          afterPersistFailure.map((entry) =>
            entry.clientUploadId === attachment.clientUploadId
              ? {
                  ...entry,
                  status: 'local-error',
                  error: '浏览器未能保存附件摘要。'
                }
              : entry
          )
        );
      }
      setSendError('浏览器未能保存附件摘要；未上传该文件，请释放存储空间后重试。');
      return;
    }
    void uploadAttachment(
      chat.chatId,
      attachment.clientUploadId,
      attachment.filename,
      blob,
      sha256
    );
  };

  /**
   * Remove the pending identity only after the draft action it belongs to is
   * durable. The ownership check happens before any draft write, so a late
   * GET/ACK from a remounted view cannot clear a newer submission.
   */
  const settleAcknowledgedInput = (
    inputId: string,
    snapshot: string,
    submittedRevision: number,
    clearDraft: boolean,
    refs: readonly ChatProjectRef[] = []
  ): boolean => {
    const owner = getPendingSubmission(chat.chatId);
    if (owner === null || owner.inputId !== inputId) return false;

    const availability = chatDraftAvailability(chat.chatId);
    if (availability === 'unreadable') {
      markPendingSubmissionUnknown(chat.chatId, inputId);
      setSendError(
        '无法确认当前草稿是否已保存；已保留原提交身份，请恢复浏览器存储后再核对。'
      );
      return false;
    }

    if (owner.preserveDraft === true) {
      if (!settlePendingSubmission(chat.chatId, inputId)) {
        markPendingSubmissionUnknown(chat.chatId, inputId);
        setSendError(
          '服务结果已确认，但本页未能移除原提交身份；请恢复浏览器存储后再次核对。'
        );
        return false;
      }
      return true;
    }

    const current = loadChatDraft(chat.chatId);
    const liveEdit = isChatDraftEdited(chat.chatId);
    const sameGeneration =
      owner.draftEditId !== undefined
        ? current.editId === owner.draftEditId
        : current.editId === undefined &&
          current.activeSkill === owner.activeSkill &&
          draftIsSubmittedSnapshot(
            current.text,
            snapshot,
            current.revision,
            submittedRevision
          );
    if (clearDraft && availability === 'present' && sameGeneration) {
      for (const attachment of current.attachments) {
        void deleteAttachmentBlob(chat.chatId, attachment.clientUploadId);
      }
      if (!clearChatDraft(chat.chatId)) {
        markPendingSubmissionUnknown(chat.chatId, inputId);
        setDraftUnsaved(true);
        setSendError(
          '服务结果已确认，但本页未能保存清空后的草稿；已保留原身份和可见文字。请恢复浏览器存储后再核对。'
        );
        return false;
      }
      draftRevisionRef.current = loadChatDraft(chat.chatId).revision;
      setDraft('');
      setDraftRefs([]);
      setDraftActiveSkill(null);
      setDraftPastedBlocks([]);
      setQuotedText(undefined);
      setDraftUnsaved(false);
    } else if (liveEdit || availability === 'present') {
      if (!persistChatDraft(chat.chatId)) {
        markPendingSubmissionUnknown(chat.chatId, inputId);
        setDraftUnsaved(true);
        setSendError(
          '服务结果已确认，但本页未能保存当前草稿；已保留原身份，请恢复浏览器存储后再核对。'
        );
        return false;
      }
      setDraftUnsaved(false);
    } else if (!clearDraft) {
      const parsedSkillSnapshot =
        owner.activeSkill !== undefined ? parseFormattedSkillMessage(snapshot) : null;
      const restoredText =
        owner.activeSkill !== undefined &&
        parsedSkillSnapshot?.skillName === owner.activeSkill
          ? parsedSkillSnapshot.body
          : snapshot;
      const restored = restoreChatDraft(
        chat.chatId,
        restoredText,
        refs,
        owner.draftAttachments ?? [],
        owner.activeSkill
      );
      if (restored === undefined) {
        markPendingSubmissionUnknown(chat.chatId, inputId);
        setDraftUnsaved(true);
        setSendError(
          '原提交结果已确认，但本页确认无可用草稿且未能恢复提交快照；已保留原身份，请恢复浏览器存储后再核对。'
        );
        return false;
      }
      draftRevisionRef.current = restored.revision;
      setDraft(restored.text);
      setDraftRefs(restored.projectRefs);
      setDraftActiveSkill(restored.activeSkill ?? null);
      setDraftUnsaved(false);
    } else {
      // Accepted with a confirmed missing key and no later edit: the sent text
      // is consumed, so keep the editor empty and do not recreate a draft.
      setDraftUnsaved(false);
    }
    if (!settlePendingSubmission(chat.chatId, inputId)) {
      markPendingSubmissionUnknown(chat.chatId, inputId);
      setSendError(
        '服务结果已确认，但本页未能移除原提交身份；请恢复浏览器存储后再次核对。'
      );
      return false;
    }
    return true;
  };

  const settleLocalCommandFromRecord = (
    intent: LocalCommandIntent,
    record: ChatRecord,
    focusOwner: HTMLElement | null = null
  ): boolean => {
    const activeIntent = getLocalCommandIntent(intent.chatId);
    if (
      activeIntent === null ||
      activeIntent.commandId !== intent.commandId
    ) {
      if (activeChatIdRef.current === intent.chatId) {
        setLocalCommandRecords((current) => mergeRecords(current, [record]));
        focusComposerForAction(intent.commandId, focusOwner);
      }
      return false;
    }
    const active = activeChatIdRef.current === intent.chatId;
    const availability = chatDraftAvailability(intent.chatId);
    if (availability === 'unreadable') {
      markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
      if (active) {
        setSendError(
          '无法确认当前草稿是否已保存；已保留原命令身份，请恢复浏览器存储后再核对。'
        );
      }
      return false;
    }
    const currentDraft = loadChatDraft(intent.chatId);
    const sameGeneration = currentDraft.editId === intent.draftEditId;
    if (sameGeneration) {
      if (!clearChatDraft(intent.chatId)) {
        markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
        if (active) {
          setDraftUnsaved(true);
          setSendError(
            '本机命令已确认，但本页未能清空草稿；已保留原命令身份，请恢复浏览器存储后再核对。'
          );
        }
        return false;
      }
      if (active) {
        draftRevisionRef.current = loadChatDraft(intent.chatId).revision;
        setDraft('');
        setDraftRefs([]);
        setDraftAttachments([]);
        setDraftActiveSkill(null);
        setDraftUnsaved(false);
      }
    } else if (availability === 'present' && !persistChatDraft(intent.chatId)) {
      markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
      if (active) {
        setDraftUnsaved(true);
        setSendError(
          '本机命令已确认，但本页未能保存当前草稿；已保留原命令身份，请恢复浏览器存储后再核对。'
        );
      }
      return false;
    }
    if (!clearLocalCommandIntent(intent.chatId, intent.commandId)) {
      markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
      if (active) {
        setSendError(
          '本机命令已确认，但本页未能移除原命令身份；请恢复浏览器存储后再核对。'
        );
      }
      return false;
    }
    if (active) {
      setLocalCommandRecords((current) => mergeRecords(current, [record]));
      setLocalCommandCheck(null);
      setLocalCommandNotice('本机命令已确认并记录。');
      setSendError(null);
      focusComposerForAction(intent.commandId, focusOwner);
      void data.refresh().catch(() => undefined);
    }
    return true;
  };

  const deliverLocalCommand = async (
    intent: LocalCommandIntent,
    options: {
      readonly resubmit: boolean;
      readonly focusOwner?: HTMLElement | null;
    }
  ): Promise<void> => {
    const current = getLocalCommandIntent(intent.chatId);
    if (current === null || current.commandId !== intent.commandId) return;
    const livePending = getPendingSubmission(intent.chatId);
    if (
      !mountedRef.current ||
      activeChatIdRef.current !== intent.chatId ||
      sendingRef.current ||
      localCommandBusyRef.current ||
      livePending !== null
    ) {
      setSendError(
        '当前仍有未结算的普通提交或已离开聊天；未发送本机命令，不会抢占写锁。'
      );
      return;
    }
    if (options.resubmit) {
      if (current.phase !== 'unknown') return;
      if (!beginLocalCommandResubmit(intent.chatId, intent.commandId)) {
        setSendError(
          '本页未能保存再次提交的原命令身份；未发送。请恢复浏览器存储后显式重试。'
        );
        return;
      }
    } else if (current.phase !== 'submitting') {
      return;
    }
    localCommandBusyRef.current = true;
    setLocalCommandBusy(true);
    setSendError(null);
    setLocalCommandNotice(null);
    try {
      const livePendingBeforePost = getPendingSubmission(intent.chatId);
      if (
        !mountedRef.current ||
        activeChatIdRef.current !== intent.chatId ||
        sendingRef.current ||
        livePendingBeforePost !== null
      ) {
        markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
        if (activeChatIdRef.current === intent.chatId) {
          setSendError(
            '写入归属已变化或已离开聊天；未发送本机命令，已保留原命令身份和文本。'
          );
        }
        return;
      }
      const receipt = await chatApi.runLocalCommand(intent.chatId, {
        commandId: intent.commandId,
        text: intent.text
      });
      const latest = getLocalCommandIntent(intent.chatId);
      if (latest === null || latest.commandId !== intent.commandId) return;
      if (!matchesLocalCommandReceipt(receipt, intent)) {
        markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
        if (activeChatIdRef.current === intent.chatId) {
          setSendError(
            '本机命令回执不属于原命令身份；已保留原命令 ID 和文本，未自动重发。'
          );
        }
        return;
      }
      settleLocalCommandFromRecord(intent, receipt.record, options.focusOwner ?? null);
    } catch (error) {
      const latest = getLocalCommandIntent(intent.chatId);
      if (latest === null || latest.commandId !== intent.commandId) return;
      if (
        error instanceof ApiError &&
        isDefiniteLocalCommandRefusal(error.status, error.reasonCode)
      ) {
        if (clearLocalCommandIntent(intent.chatId, intent.commandId)) {
          if (activeChatIdRef.current === intent.chatId) {
            setLocalCommandCheck(null);
            setSendError(
              `本机命令未受理：${localCommandRefusalMessage(error.reasonCode)}。草稿已保留。`
            );
          }
        } else {
          markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
          if (activeChatIdRef.current === intent.chatId) {
            setSendError(
              '本机命令未受理，但本页未能移除原命令身份；请恢复浏览器存储后再核对。'
            );
          }
        }
        if (activeChatIdRef.current === intent.chatId) {
          void data.refresh().catch(() => undefined);
        }
        return;
      }
      markLocalCommandIntentUnknown(intent.chatId, intent.commandId);
      if (activeChatIdRef.current === intent.chatId) {
        setSendError(
          '本机命令结果未确认；已保留原命令 ID 和文本。可核对原命令，不会自动重试。'
        );
        void data.refresh().catch(() => undefined);
      }
    } finally {
      if (activeChatIdRef.current === intent.chatId) {
        localCommandBusyRef.current = false;
        setLocalCommandBusy(false);
        focusComposerForAction(intent.commandId, options.focusOwner ?? null);
      }
    }
  };

  const sendLocalCommand = async (
    text: string,
    command: 'help' | 'status'
  ): Promise<void> => {
    const focusOwner = currentFocusOwner();
    const existing = getLocalCommandIntent(chat.chatId);
    if (
      existing !== null &&
      (existing.phase === 'submitting' || existing.phase === 'unknown')
    ) {
      setSendError(
        '仍有未结算的本机命令；请先核对原命令，不会创建新的命令 ID。'
      );
      return;
    }
    if (archived) {
      setSendError('聊天已归档，不能发起新的本机命令。');
      return;
    }
    const livePending = getPendingSubmission(chat.chatId);
    if (
      sendingRef.current ||
      livePending !== null ||
      localCommandBusyRef.current
    ) {
      setSendError(
        livePending?.phase === 'submitting' || sendingRef.current
          ? '原提交仍在处理中，请等待结果，不会创建新的本机命令。'
          : '上次发送结果未确认，请先核对原提交。'
      );
      return;
    }
    const currentDraft = loadChatDraft(chat.chatId);
    if (currentDraft.projectRefs.length > 0 || currentDraft.attachments.length > 0) {
      setSendError('本机命令不能附带项目引用或附件；请移除后再发送。');
      return;
    }
    if (!persistChatDraft(chat.chatId)) {
      setDraftUnsaved(true);
      setSendError('本页未能保存当前草稿；未发送。请恢复浏览器存储后显式重试。');
      return;
    }
    setDraftUnsaved(false);
    const draftEditId = ensureChatDraftEditId(chat.chatId);
    if (draftEditId === undefined) {
      setDraftUnsaved(true);
      setSendError(
        '本页未能保存当前草稿版本；未发送。请恢复浏览器存储后显式重试。'
      );
      return;
    }
    const intent: LocalCommandIntent = {
      chatId: chat.chatId,
      commandId: crypto.randomUUID(),
      text,
      command,
      draftEditId,
      phase: 'submitting'
    };
    if (!setLocalCommandIntent(intent)) {
      setSendError(
        '本页未能保存原命令身份；未发送。请恢复浏览器存储后显式重试。'
      );
      return;
    }
    localCommandFocusRef.current = focusOwner
      ? {
          commandId: intent.commandId,
          element: focusOwner,
          superseded: false,
          settled: false
        }
      : null;
    setLocalCommandCheck(null);
    await deliverLocalCommand(intent, { resubmit: false, focusOwner });
  };

  const checkLocalCommand = async (): Promise<void> => {
    const focusOwner = currentFocusOwner();
    const intent = getLocalCommandIntent(chat.chatId);
    if (
      intent === null ||
      intent.phase !== 'unknown' ||
      checkingLocalCommand ||
      localCommandBusy
    ) {
      return;
    }
    localCommandFocusRef.current = focusOwner
      ? {
          commandId: intent.commandId,
          element: focusOwner,
          superseded: false,
          settled: false
        }
      : null;
    setCheckingLocalCommand(true);
    setSendError(null);
    setLocalCommandNotice(null);
    try {
      const records = await listAllRecords(chat.chatId);
      if (activeChatIdRef.current !== intent.chatId) return;
      const latest = getLocalCommandIntent(intent.chatId);
      if (
        latest === null ||
        latest.commandId !== intent.commandId ||
        latest.phase !== 'unknown'
      ) {
        return;
      }
      const found = findLocalCommandRecord(records, intent);
      if (found.status === 'one') {
        settleLocalCommandFromRecord(intent, found.record, focusOwner);
        return;
      }
      if (found.status === 'ambiguous') {
        setLocalCommandCheck({ commandId: intent.commandId, status: 'ambiguous' });
        setSendError(
          '核对发现多条不一致的本机命令记录；已保留原命令身份，未自动重发。'
        );
        return;
      }
      setLocalCommandCheck({ commandId: intent.commandId, status: 'not_found' });
      setLocalCommandNotice(
        data.chat.status === 'archived'
          ? '未找到原命令记录；此聊天已归档，只能只读核对。'
          : '未找到原命令记录；不会自动重发。可显式再次提交原命令。'
      );
    } catch {
      if (activeChatIdRef.current !== intent.chatId) return;
      setSendError('核对原命令失败；已保留原命令身份，未自动重发。');
    } finally {
      if (activeChatIdRef.current === intent.chatId) {
        setCheckingLocalCommand(false);
      }
    }
  };

  const resubmitLocalCommand = async (): Promise<void> => {
    const focusOwner = currentFocusOwner();
    const intent = getLocalCommandIntent(chat.chatId);
    if (
      intent === null ||
      intent.phase !== 'unknown' ||
      checkingLocalCommand ||
      localCommandBusy ||
      localCommandCheck?.commandId !== intent.commandId ||
      localCommandCheck.status !== 'not_found'
    ) {
      return;
    }
    const livePendingStart = getPendingSubmission(chat.chatId);
    if (
      !mountedRef.current ||
      activeChatIdRef.current !== chat.chatId ||
      sendingRef.current ||
      localCommandBusyRef.current ||
      livePendingStart !== null
    ) {
      setSendError(
        '当前仍有未结算的普通提交或已离开聊天；未再次提交原命令，不会抢占写锁。'
      );
      return;
    }
    if (archived) {
      setSendError('聊天已归档；只能只读核对原命令，不能再次提交。');
      return;
    }
    localCommandFocusRef.current = focusOwner
      ? {
          commandId: intent.commandId,
          element: focusOwner,
          superseded: false,
          settled: false
        }
      : null;
    setCheckingLocalCommand(true);
    setSendError(null);
    try {
      const records = await listAllRecords(chat.chatId);
      if (!mountedRef.current || activeChatIdRef.current !== intent.chatId) return;
      const latest = getLocalCommandIntent(intent.chatId);
      if (
        latest === null ||
        latest.commandId !== intent.commandId ||
        latest.phase !== 'unknown'
      ) {
        return;
      }
      const found = findLocalCommandRecord(records, intent);
      if (found.status === 'one') {
        settleLocalCommandFromRecord(intent, found.record, focusOwner);
        return;
      }
      if (found.status === 'ambiguous') {
        setLocalCommandCheck({ commandId: intent.commandId, status: 'ambiguous' });
        setSendError(
          '再次核对发现多条不一致的本机命令记录；已保留原命令身份，未重发。'
        );
        return;
      }
    } catch {
      if (activeChatIdRef.current !== intent.chatId) return;
      setSendError('再次核对原命令失败；已保留原命令身份，未重发。');
      return;
    } finally {
      if (activeChatIdRef.current === intent.chatId) {
        setCheckingLocalCommand(false);
      }
    }
    const livePendingEnd = getPendingSubmission(chat.chatId);
    if (
      !mountedRef.current ||
      activeChatIdRef.current !== chat.chatId ||
      sendingRef.current ||
      localCommandBusyRef.current ||
      livePendingEnd !== null
    ) {
      setSendError(
        '当前仍有未结算的普通提交或已离开聊天；未再次提交原命令，不会抢占写锁。'
      );
      return;
    }
    await deliverLocalCommand(intent, { resubmit: true, focusOwner });
  };

  const claimPriorityFocus = (element: HTMLElement) => {
    if (priorityIntent === null) return;
    focusOwnerRef.current = {
      operationId: priorityIntent.operationId,
      element
    };
  };

  const claimPriorityKeyboardFocus = (
    event: ReactKeyboardEvent<HTMLButtonElement>
  ) => {
    if (
      event.key === 'Enter' ||
      event.key === ' ' ||
      event.key === 'Spacebar'
    ) {
      claimPriorityFocus(event.currentTarget);
    }
  };

  const focusPriorityFallback = (operationId?: string) => {
    const root = workspaceRef.current;
    if (root === null) return;
    const target =
      root.querySelector<HTMLButtonElement>('.composer__stop') ??
      root.querySelector<HTMLTextAreaElement>('.composer textarea');
    if (target === null) return;
    if (operationId !== undefined) {
      focusOwnerRef.current = { operationId, element: target };
      programmaticFocusRef.current = target;
    }
    target.focus();
  };

  const focusAfterPriorityAction = (intent: PriorityControlIntent) => {
    const owner = focusOwnerRef.current;
    if (owner === null || owner.operationId !== intent.operationId) return;
    const active = document.activeElement;
    const ownsFocus =
      active === owner.element ||
      (!owner.element.isConnected && active === document.body);
    if (!ownsFocus) return;
    focusPriorityFallback(intent.operationId);
    focusOwnerRef.current = null;
  };

  const beginPriorityIntent = (
    inputId: string,
    expectedCurrentInputId: string,
    phase: PriorityControlPhase
  ): PriorityControlIntent | null => {
    if (
      contextRestartBusyRef.current ||
      getContextRestartIntent(chat.chatId) !== null
    ) {
      setPriorityError('重新开始上下文待核对；暂不能中断并发送。');
      return null;
    }
    if (getPriorityControl(chat.chatId) !== null) {
      setPriorityError('已有中断并发送请求尚未结算；不会生成新的操作。');
      return null;
    }
    const intent: PriorityControlIntent = {
      chatId: chat.chatId,
      inputId,
      expectedCurrentInputId,
      operationId: crypto.randomUUID(),
      phase
    };
    if (!setPriorityControl(intent)) {
      setPriorityError(
        '本页未能保存中断并发送的原操作；未发送。请恢复浏览器存储后显式重试。'
      );
      return null;
    }
    focusPriorityFallback(intent.operationId);
    return intent;
  };

  const deliverPriorityControl = async (
    intent: PriorityControlIntent
  ): Promise<void> => {
    if (priorityBusyRef.current) return;
    const current = getPriorityControl(chat.chatId);
    if (current === null || current.operationId !== intent.operationId) {
      setPriorityError('原中断并发送操作已变化；不会用新操作替代。');
      return;
    }
    priorityBusyRef.current = true;
    setPriorityBusy(true);
    setPriorityError(null);
    setPriorityNotice(null);
    setPriorityNoticeFor(null);
    try {
      if (
        !updatePriorityControl(chat.chatId, intent.operationId, 'control_pending')
      ) {
        setPriorityError(
          '本页未能保存停止请求的发送状态；未发送。请恢复浏览器存储后显式继续原请求。'
        );
        return;
      }
      const receipt = await chatApi.interruptAndSend(chat.chatId, intent.inputId, {
        operationId: intent.operationId,
        expectedCurrentInputId: intent.expectedCurrentInputId
      });
      if (
        !priorityReceiptMatches(
          receipt,
          chat.chatId,
          intent.inputId,
          intent.operationId
        )
      ) {
        markPriorityControlRecoverable(chat.chatId, intent.operationId);
        setPriorityError(
          '中断并发送回执与原请求不一致；已保留原操作，不会自动重试。'
        );
        return;
      }
      if (receipt.stop.status === 'failed') {
        clearPriorityControl(chat.chatId, intent.operationId);
        setPriorityError(priorityReceiptMessage(receipt));
      } else if (receipt.stop.status === 'unknown') {
        markPriorityControlRecoverable(chat.chatId, intent.operationId);
        setPriorityError(priorityReceiptMessage(receipt));
      } else {
        clearPriorityControl(chat.chatId, intent.operationId);
        setPriorityNotice(priorityReceiptMessage(receipt));
        setPriorityNoticeFor({
          inputId: intent.inputId,
          operationId: intent.operationId,
          expectedCurrentInputId: intent.expectedCurrentInputId
        });
        focusAfterPriorityAction(intent);
      }
      await data.refresh().catch(() => undefined);
    } catch (error) {
      if (error instanceof ApiError && isDefinitivePriorityRefusal(error)) {
        clearPriorityControl(chat.chatId, intent.operationId);
        setPriorityError(`未能中断并发送：${priorityConflictMessage(error.reasonCode)}`);
        focusAfterPriorityAction(intent);
        await data.refresh().catch(() => undefined);
      } else {
        markPriorityControlRecoverable(chat.chatId, intent.operationId);
        setPriorityError(
          '中断并发送结果未确认；已保留原操作，请显式继续原请求，不会自动重试。'
        );
      }
    } finally {
      priorityBusyRef.current = false;
      setPriorityBusy(false);
    }
  };

  const send = async (
    text: string,
    refs: readonly ChatProjectRef[],
    options: {
      readonly interrupt?: { readonly expectedCurrentInputId: string };
      readonly ordinary?: boolean;
      readonly authorizedEditId?: string;
      readonly focusOwner?: HTMLElement | null;
      readonly preserveDraft?: boolean;
    } = {}
  ): Promise<boolean> => {
    if (imageInputBlockReason !== null) {
      setSendError(imageInputBlockReason);
      return false;
    }
    if (pendingSubmission) {
      setSendError(
        pendingSubmission.phase === 'submitting'
          ? '原提交仍在处理中，请等待结果，不会生成新的 inputId。'
          : '上次发送结果未确认，请先核对原提交，不会自动生成新的 inputId。'
      );
      return false;
    }
    if (localCommandBusy || getLocalCommandIntent(chat.chatId)?.phase === 'submitting') {
      setSendError('本机命令仍在处理中，请等待结果，不会生成新的操作。');
      return false;
    }
    const currentDraft = loadChatDraft(chat.chatId);
    const preserveDraft = options.preserveDraft === true;
    const draftAttachmentsForSend = preserveDraft ? [] : currentDraft.attachments;
    const draftProjectRefsForSend = preserveDraft ? [] : currentDraft.projectRefs;
    const shellCommand = options.ordinary ? null : parseShellCommandInput(text);
    if (shellCommand !== null) {
      if (
        refs.length > 0 ||
        draftProjectRefsForSend.length > 0 ||
        draftAttachmentsForSend.length > 0 ||
        draftPastedBlocks.length > 0
      ) {
        setSendError('本机命令 `!` 不能附带附件或文件引用，请先移除后再运行。');
        return false;
      }
      if (data.chat.directory === undefined || data.chat.directory.trim() === '') {
        setSendError('请先为对话绑定工作区目录，再使用 `!` 运行本机命令。');
        return false;
      }
      if (archived) {
        setSendError('聊天已归档，不能运行本机命令。');
        return false;
      }
      if (shellCommandBusyRef.current) {
        setSendError('本机命令仍在运行，请等待本次输出返回。');
        return false;
      }
      shellCommandBusyRef.current = true;
      setShellCommandBusy(true);
      setSendError(null);
      try {
        const receipt = await chatApi.runShellCommand(chat.chatId, {
          commandId: crypto.randomUUID(),
          command: shellCommand
        });
        setLocalCommandRecords((current) => mergeRecords(current, [receipt.record]));
        const current = loadChatDraft(chat.chatId);
        if (current.text.trim() === text.trim()) {
          clearChatDraft(chat.chatId);
          draftRevisionRef.current = loadChatDraft(chat.chatId).revision;
          setDraft('');
          setDraftRefs([]);
          setDraftAttachments([]);
          setDraftActiveSkill(null);
          setDraftPastedBlocks([]);
          setDraftUnsaved(false);
        }
        return true;
      } catch (error) {
        setSendError(`本机命令执行失败：${errorMessage(error)}。草稿已保留。`);
        return false;
      } finally {
        shellCommandBusyRef.current = false;
        setShellCommandBusy(false);
      }
    }
    const localDraftIntent = options.ordinary
      ? ({ kind: 'none' } as const)
      : parseLocalCommandInput(text);
    if (options.interrupt !== undefined && localDraftIntent.kind !== 'none') {
      setPriorityError('本机命令不能中断并发送；请作为普通本机命令提交。');
      return false;
    }
    if (localDraftIntent.kind === 'local') {
      if (
        refs.length > 0 ||
        draftProjectRefsForSend.length > 0 ||
        draftAttachmentsForSend.length > 0
      ) {
        setSendError('本机命令不能附带项目引用或附件；请移除后再发送。');
        return false;
      }
      await sendLocalCommand(text, localDraftIntent.command);
      return true;
    }
    if (localDraftIntent.kind === 'unknown') {
      setSendError('这是命令样式的输入；请使用“作为普通消息发送”。');
      return false;
    }
    if (
      contextRestartBusyRef.current ||
      getContextRestartIntent(chat.chatId) !== null
    ) {
      setSendError(
        '重新开始上下文待核对；普通消息和目录命令暂不能提交。草稿、本机命令和只读核对仍可用。'
      );
      return false;
    }
    if (compactingRef.current) {
      setSendError('正在压缩上下文，请等待压缩完成后再发送。');
      return false;
    }
    if (permissionBusyRef.current) {
      setSendError('正在更新权限模式，确认完成前暂不可发送。');
      return false;
    }
    const commandIntent = options.ordinary
      ? ({ kind: 'none' } as const)
      : parseDirectoryCommandInput(text);
    if (commandIntent.kind === 'invalid') {
      setSendError(commandIntent.message);
      return false;
    }
    const sendKind =
      commandIntent.kind === 'valid' ? 'directory_command' : 'message';
    const interruptExpected = options.interrupt?.expectedCurrentInputId;
    if (interruptExpected !== undefined) {
      if (sendKind !== 'message') {
        setPriorityError('目录命令不能中断并发送；请作为普通目录命令提交。');
        return false;
      }
      if (
        archived ||
        data.chat.queuePaused ||
        data.chat.currentInputId !== interruptExpected ||
        getPriorityControl(chat.chatId) !== null ||
        data.inputs.some((input) => input.priority === true) ||
        priorityBusyRef.current
      ) {
        setPriorityError(
          '当前轮已变化、已有优先消息或已有未结算请求；未发送，也不会改投到后继轮。'
        );
        return false;
      }
      setPriorityError(null);
      setPriorityNotice(null);
    }
    if (
      sendKind === 'directory_command' &&
      (refs.length > 0 || draftAttachmentsForSend.length > 0)
    ) {
      setSendError('目录命令不能附带项目引用或附件；请移除后再发送。');
      return false;
    }
    if (draftAttachmentsForSend.some((attachment) => attachment.status !== 'ready')) {
      setSendError('附件尚未完成暂存或核对；不会发送缺少内容的输入。');
      return false;
    }
    if (
      draftAttachmentsForSend.some(
        (attachment) => attachment.status === 'ready' && !attachment.attachmentId
      )
    ) {
      setSendError('附件身份尚未确认；请核对或移除后再发送。');
      return false;
    }
    const attachmentIds = draftAttachmentsForSend.flatMap((attachment) =>
      attachment.attachmentId === undefined ? [] : [attachment.attachmentId]
    );
    const stored = refreshPendingSubmission(chat.chatId);
    if (stored) {
      setSendError(
        '发现本标签页仍有未结算的原提交；请先核对原提交，不会用新 inputId 覆盖。'
      );
      return false;
    }
    if (!persistChatDraft(chat.chatId)) {
      setDraftUnsaved(true);
      setSendError(
        '本页未能保存当前草稿；未发送。请恢复浏览器存储后显式重试。'
      );
      return false;
    }
    setDraftUnsaved(false);
    const draftEditId = options.preserveDraft
      ? undefined
      : ensureChatDraftEditId(chat.chatId);
    if (!options.preserveDraft && draftEditId === undefined) {
      setDraftUnsaved(true);
      setSendError(
        '本页未能保存当前草稿版本；未发送。请恢复浏览器存储后显式重试。'
      );
      return false;
    }
    if (
      options.authorizedEditId !== undefined &&
      draftEditId !== options.authorizedEditId
    ) {
      setSendError('草稿已变化；请重新选择“作为普通消息发送”。');
      return false;
    }
    const snapshot = text;
    const submittedRevision = draftRevisionRef.current;
    const submittedActiveSkill = options.preserveDraft
      ? undefined
      : currentDraft.activeSkill;
    const inputId = crypto.randomUUID();
    const pendingPriorityIntent =
      interruptExpected === undefined
        ? null
        : beginPriorityIntent(inputId, interruptExpected, 'submitting');
    if (interruptExpected !== undefined && pendingPriorityIntent === null) return false;
    if (
      !setPendingSubmission(chat.chatId, {
        inputId,
        snapshot,
        phase: 'submitting',
        draftRevision: submittedRevision,
        ...(draftEditId === undefined ? {} : { draftEditId }),
        ...(options.preserveDraft === true ? { preserveDraft: true } : {}),
        ...(submittedActiveSkill === undefined
          ? {}
          : { activeSkill: submittedActiveSkill }),
        ...(refs.length === 0 ? {} : { projectRefs: refs }),
        ...(refs.length === 0 && draftAttachmentsForSend.length === 0
          ? {}
          : { draftAttachments: draftAttachmentsForSend })
      })
    ) {
      if (pendingPriorityIntent !== null) {
        clearPriorityControl(chat.chatId, pendingPriorityIntent.operationId);
      }
      setSendError('本页未能保存原提交身份；未发送。请恢复浏览器存储后显式重试。');
      return false;
    }
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    setStopNotice(null);
    setActionError(null);
    setCompactionError(null);
    try {
      const receipt = await chatApi.submitInput(chat.chatId, {
        inputId,
        kind: sendKind,
        text: snapshot,
        ...(refs.length === 0 ? {} : { projectRefs: refs }),
        ...(attachmentIds.length === 0 ? {} : { attachmentIds })
      });
      const receiptChatId = (receipt as { chatId?: unknown }).chatId;
      const receiptStatus = (receipt as { status?: unknown }).status;
      const receiptMatches =
        receipt.inputId === inputId &&
        receiptChatId === chat.chatId &&
        (receiptStatus === 'accepted' ||
          receiptStatus === 'duplicate' ||
          receiptStatus === 'rejected') &&
        (receipt.input === undefined ||
          (receipt.input.inputId === inputId && receipt.input.chatId === chat.chatId));
      if (!receiptMatches) {
        markPendingSubmissionUnknown(chat.chatId, inputId);
        if (pendingPriorityIntent !== null) {
          updatePriorityControl(chat.chatId, pendingPriorityIntent.operationId, 'submit_unknown');
        }
        setSendError('服务回执不属于原提交身份；已保留原 inputId，请核对原提交。');
        return false;
      }
      if (receipt.status === 'accepted' || receipt.status === 'duplicate') {
        if (pendingPriorityIntent !== null) {
          if (
            !updatePriorityControl(
              chat.chatId,
              pendingPriorityIntent.operationId,
              'admitted'
            )
          ) {
            markPendingSubmissionUnknown(chat.chatId, inputId);
            setPriorityError(
              '原消息已受理，但本页未能保存中断并发送的继续状态；已保留原提交身份，请恢复浏览器存储后核对。'
            );
            return false;
          }
          settleAcknowledgedInput(inputId, snapshot, submittedRevision, true, refs);
          await deliverPriorityControl({
            ...pendingPriorityIntent,
            phase: 'admitted'
          });
        } else {
          settleAcknowledgedInput(inputId, snapshot, submittedRevision, true, refs);
          if (sendKind === 'directory_command') {
            void data.refresh().catch(() => undefined);
          }
        }
        return true;
      } else {
        if (pendingPriorityIntent !== null) {
          clearPriorityControl(chat.chatId, pendingPriorityIntent.operationId);
        }
        if (!settleAcknowledgedInput(inputId, snapshot, submittedRevision, false, refs)) {
          return false;
        }
        setSendError(
          receipt.reasonCode
            ? `${sendKind === 'directory_command' ? '目录命令未受理' : '消息未受理'}：${reasonLabel(receipt.reasonCode)}`
            : `${sendKind === 'directory_command' ? '目录命令未受理' : '消息未受理'}，输入已保留。`
        );
        return false;
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        if (pendingPriorityIntent !== null) {
          clearPriorityControl(chat.chatId, pendingPriorityIntent.operationId);
        }
        if (!settleAcknowledgedInput(inputId, snapshot, submittedRevision, false, refs)) {
          return false;
        }
        setSendError(
          `未发送：${reasonLabel(error.reasonCode) ?? '项目引用或输入未通过校验'}。草稿已保留。`
        );
        return false;
      }
      markPendingSubmissionUnknown(chat.chatId, inputId);
      if (pendingPriorityIntent !== null) {
        updatePriorityControl(chat.chatId, pendingPriorityIntent.operationId, 'submit_unknown');
      }
      setSendError('发送结果未确认：已保留原 input 身份和文本，请先核对原提交。');
      await data.refresh().catch(() => undefined);
      return false;
    } finally {
      sendingRef.current = false;
      setSending(false);
      if (
        options.ordinary &&
        activeChatIdRef.current === chat.chatId
      ) {
        focusComposerIfOwned(options.focusOwner ?? null);
      }
    }
  };

  const sendOrdinary = async (
    text: string,
    refs: readonly ChatProjectRef[]
  ): Promise<void> => {
    if (imageInputBlockReason !== null) {
      setSendError(imageInputBlockReason);
      return;
    }
    const focusOwner = currentFocusOwner();
    const persisted = loadChatDraft(chat.chatId);
    const expectedBaseText = composeQuotedText(
      persisted.quotedText,
      composeTextWithPastedBlocks(persisted.text, persisted.pastedBlocks ?? [])
    );
    const stagedShare = getStagedShareDraft(chat.chatId);
    const expectedText =
      stagedShare !== null
        ? composeStagedShareOutgoingText(stagedShare.stagedEnvelopeMarkdown, expectedBaseText)
        : expectedBaseText;
    if (
      (expectedText !== text && expectedBaseText !== text) ||
      !sameProjectRefs(persisted.projectRefs, refs)
    ) {
      setSendError('草稿已变化；请重新选择“作为普通消息发送”。');
      return;
    }
    const authorizedEditId = ensureChatDraftEditId(chat.chatId);
    if (authorizedEditId === undefined) {
      setDraftUnsaved(true);
      setSendError(
        '本页未能保存当前草稿版本；未发送。请恢复浏览器存储后显式重试。'
      );
      return;
    }
    await send(text, refs, {
      ordinary: true,
      authorizedEditId,
      focusOwner
    });
  };

  const interruptDraft = async (
    text: string,
    refs: readonly ChatProjectRef[]
  ): Promise<boolean> => {
    if (imageInputBlockReason !== null) {
      setPriorityError(imageInputBlockReason);
      return false;
    }
    const expected = data.chat.currentInputId;
    if (expected === undefined || !activeTurn) {
      setPriorityError('当前没有可中断的轮次；未发送。');
      return false;
    }
    return await send(text, refs, { interrupt: { expectedCurrentInputId: expected } });
  };

  const interruptPending = async (input: ChatInput) => {
    if (
      contextRestartBusyRef.current ||
      getContextRestartIntent(chat.chatId) !== null
    ) {
      setPriorityError('重新开始上下文待核对；暂不能中断并发送。');
      return;
    }
    setPriorityError(null);
    setPriorityNotice(null);
    const expected = data.chat.currentInputId;
    if (expected === undefined || !activeTurn) {
      setPriorityError('当前没有可中断的轮次；未发送。');
      return;
    }
    if (
      input.chatId !== chat.chatId ||
      input.kind !== 'message' ||
      input.status !== 'pending'
    ) {
      setPriorityError('只有仍在排队的消息可以中断并发送。');
      return;
    }
    if (
      pendingSubmission !== null ||
      priorityIntent !== null ||
      priorityBusyRef.current ||
      data.inputs.some((entry) => entry.priority === true)
    ) {
      setPriorityError('已有优先消息或未结算的提交/中断请求；不会生成新的操作。');
      return;
    }
    const intent = beginPriorityIntent(input.inputId, expected, 'admitted');
    if (intent !== null) await deliverPriorityControl(intent);
  };

  const checkPending = async () => {
    const pending = getPendingSubmission(chat.chatId);
    if (!pending || checkingPending) return;
    if (pending.phase === 'submitting') {
      setSendError('原提交仍在处理中；请等待结果，不会以新 ID 重发。');
      return;
    }
    setCheckingPending(true);
    setSendError(null);
    try {
      const input = await chatApi.getInput(chat.chatId, pending.inputId);
      const status: unknown = (input as { status?: unknown }).status;
      if (
        input.inputId !== pending.inputId ||
        input.chatId !== chat.chatId ||
        typeof status !== 'string' ||
        !INPUT_STATUSES.has(status)
      ) {
        setSendError('核对结果不属于原提交身份或状态不完整；已保留原 inputId，未自动重发。');
        return;
      }
      const inputIsDirectory = input.kind === 'directory_command';
      if (status === 'unknown') {
        setSendError(
          inputIsDirectory
            ? '原目录命令已找到但切换结果仍未确认；已保留原 inputId，未自动重发。'
            : '原提交已找到但结果仍未确认；已保留原 inputId，未自动重发。'
        );
        return;
      }
      const notAccepted = status === 'rejected' || status === 'withdrawn';
      const priority = getPriorityControl(chat.chatId);
      if (priority?.inputId === pending.inputId) {
        if (notAccepted) {
          clearPriorityControl(chat.chatId, priority.operationId);
        } else if (
          priority.phase === 'submitting' ||
          priority.phase === 'submit_unknown'
        ) {
          if (
            !updatePriorityControl(chat.chatId, priority.operationId, 'admitted')
          ) {
            setSendError(
              '原输入已找到，但本页未能保存中断并发送的继续状态；已保留原提交身份，请恢复浏览器存储后再次核对。'
            );
            return;
          }
        }
      }
      if (
        !settleAcknowledgedInput(
          pending.inputId,
          pending.snapshot,
          pending.draftRevision ?? -1,
          !notAccepted,
          pending.projectRefs ?? []
        )
      ) {
        return;
      }
      setSendError(
        inputIsDirectory
          ? `原目录命令已核对：${directoryStatusLabel(input)}。`
          : `原提交已核对：${statusLabel(input)}。`
      );
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.status === 404 &&
        error.reasonCode === 'input_not_found'
      ) {
        const priority = getPriorityControl(chat.chatId);
        if (priority?.inputId === pending.inputId) {
          clearPriorityControl(chat.chatId, priority.operationId);
          }
        if (
          !settleAcknowledgedInput(
            pending.inputId,
            pending.snapshot,
            pending.draftRevision ?? -1,
            false,
            pending.projectRefs ?? []
          )
        ) {
          return;
        }
        setSendError('原提交未找到；已核对未受理，可重新发送当前文本。');
      } else if (error instanceof ApiError && error.reasonCode === 'input_in_flight') {
        setSendError('原提交仍在读取项目选段；请稍后再次核对，不会重发。');
      } else {
        setSendError(`核对原提交失败：${errorMessage(error)}。未自动重发。`);
      }
    } finally {
      setCheckingPending(false);
    }
  };

  const stop = async () => {
    setStopping(true);
    setStopNotice(null);
    try {
      const receipt = await chatApi.stop(chat.chatId, crypto.randomUUID());
      setStopNotice(
        receipt.status === 'accepted' || receipt.status === 'stopped'
          ? '停止请求已受理，等待真实执行终止。'
          : `停止请求状态：${receipt.status}${receipt.reasonCode ? ` · ${reasonLabel(receipt.reasonCode)}` : ''}`
      );
      await data.refresh();
    } catch (error) {
      setStopNotice(`停止请求未完成：${errorMessage(error)}`);
    } finally {
      setStopping(false);
    }
  };

  const failContextRestart = (message: string): void => {
    focusContextRestartErrorRef.current = true;
    setContextRestartOpen(false);
    setContextRestartPlan(null);
    setContextRestartError(message);
  };

  const hasLocalChatWork = (): boolean =>
    sendingRef.current ||
    getPendingSubmission(chat.chatId) !== null ||
    localCommandBusyRef.current ||
    getLocalCommandIntent(chat.chatId) !== null ||
    priorityBusyRef.current ||
    getPriorityControl(chat.chatId) !== null ||
    stopping ||
    resuming;

  const contextRestartLocalWork =
    sending ||
    pendingSubmission !== null ||
    localCommandBusy ||
    localCommandIntent !== null ||
    priorityBusy ||
    priorityIntent !== null ||
    stopping ||
    resuming;

  const sameContextRestartPlan = (
    left: ContextRestartPlan,
    right: ContextRestartPlan
  ): boolean =>
    left.chatId === right.chatId &&
    left.roleId === right.roleId &&
    left.expectedRevision === right.expectedRevision &&
    left.expectedNativeSessionRef.runtimeId === right.expectedNativeSessionRef.runtimeId &&
    left.expectedNativeSessionRef.sessionId === right.expectedNativeSessionRef.sessionId &&
    left.expectedDirectory === right.expectedDirectory &&
    left.unavailableInputId === right.unavailableInputId &&
    left.unavailableOperationId === right.unavailableOperationId &&
    left.unavailableExecutionId === right.unavailableExecutionId;

  const readContextRestartAuthority = async (
    requireObservedFreshness = true
  ): Promise<{
    readonly chat: ChatSummary;
    readonly inputs: readonly ChatInput[];
    readonly records: readonly ChatRecord[];
  }> => {
    const [nextChat, nextInputs, nextRecords] = await Promise.all([
      chatApi.getChat(chat.chatId),
      listAllInputs(chat.chatId),
      listAllRecords(chat.chatId)
    ]);
    const current = observedChatRef.current;
    if (
      nextChat.chatId !== chat.chatId ||
      !Number.isSafeInteger(nextChat.revision) ||
      nextChat.revision < 1 ||
      typeof nextChat.updatedAt !== 'string' ||
      nextChat.revision < current.revision ||
      (nextChat.revision === current.revision &&
        nextChat.updatedAt < current.updatedAt)
    ) {
      throw new Error('聊天回读不完整或落后于当前版本，未使用该结果。');
    }
    if (requireObservedFreshness) {
      const nextInputById = new Map(nextInputs.map((input) => [input.inputId, input]));
      for (const observed of observedInputsRef.current) {
        const incoming = nextInputById.get(observed.inputId);
        if (incoming === undefined || incoming.revision < observed.revision) {
          throw new Error('输入回读落后于本页已观察到的事实，未使用该结果。');
        }
      }
      const nextRecordSequences = new Set(nextRecords.map((record) => record.sequence));
      if (
        observedRecordsRef.current.some(
          (record) => !nextRecordSequences.has(record.sequence)
        )
      ) {
        throw new Error('记录回读落后于本页已观察到的事实，未使用该结果。');
      }
      const nextInputIds = new Set(nextInputs.map((input) => input.inputId));
      for (const record of nextRecords) {
        if (record.kind !== 'input.submitted') continue;
        const submittedId =
          typeof record.data?.inputId === 'string' ? record.data.inputId : '';
        if (submittedId !== '' && !nextInputIds.has(submittedId)) {
          throw new Error('记录中的输入尚未出现在输入页，未使用该结果。');
        }
      }
    }
    const observedBoundaries = observedRecordsRef.current.filter(
      (record) => record.kind === 'chat.context_boundary'
    );
    const incomingBoundaries = nextRecords.filter(
      (record) => record.kind === 'chat.context_boundary'
    );
    const previouslyObserved =
      contextRestartObservedRecordsRef.current.chatId === chat.chatId
        ? mergeRecords(
            contextRestartObservedRecordsRef.current.records,
            observedBoundaries
          )
        : observedBoundaries;
    const mergedBoundaries = mergeRecords(previouslyObserved, incomingBoundaries);
    contextRestartObservedRecordsRef.current = {
      chatId: chat.chatId,
      records: mergedBoundaries
    };
    const applied = data.applyAuthoritativeChat(nextChat);
    return { chat: applied.chat, inputs: nextInputs, records: mergedBoundaries };
  };

  const settleContextRestart = async (
    intent: ContextRestartIntent,
    receipt?: ChatContextRestartReceipt
  ): Promise<boolean> => {
    const authority = await readContextRestartAuthority(false);
    const expected = {
      ...intent,
      operationId: intent.operationId,
      boundarySequence: receipt?.boundarySequence ?? intent.boundarySequence,
      unavailableExecutionId:
        receipt?.unavailableExecutionId ?? intent.unavailableExecutionId
    };
    const boundary = boundaryForIntent(authority.records, expected);
    const unavailableInput = authority.inputs.find(
      (input) => input.inputId === intent.unavailableInputId
    );
    if (
      boundary === undefined ||
      unavailableInput === undefined ||
      !contextBoundarySettlement(boundary, expected, unavailableInput, receipt)
    ) {
      updateContextRestartIntent(
        chat.chatId,
        intent.operationId,
        receipt === undefined ? 'unknown' : 'awaiting_readback'
      );
      setContextRestartNotice(
        '尚未找到与原操作唯一匹配的上下文分界；原操作已保留，不会自动重试。'
      );
      return false;
    }
    if (!canSettleContextBoundary(authority.chat, boundary)) {
      updateContextRestartIntent(chat.chatId, intent.operationId, 'awaiting_readback', {
        unavailableExecutionId: boundary.unavailableExecutionId,
        boundarySequence: boundary.sequence
      });
      setContextRestartNotice(
        '已找到分界记录，但聊天回读尚未到提交版本；原操作保留，请稍后核对。'
      );
      return false;
    }
    const cleared = clearContextRestartIntent(chat.chatId, intent.operationId);
    if (!cleared) {
      setContextRestartError(
        '上下文已重新开始，但本页未能清除原操作状态；请刷新后核对。'
      );
      setContextRestartNotice(null);
      await data.refresh().catch(() => undefined);
      return false;
    }
    setContextRestartError(null);
    setContextRestartNotice(
      '上下文已重新开始；旧消息、附件和记录保留。本操作不会自动发送或继续队列。'
    );
    await data.refresh().catch(() => undefined);
    window.setTimeout(() => contextRestartNoticeRef.current?.focus(), 0);
    return true;
  };

  const sendContextRestart = async (intent: ContextRestartIntent): Promise<void> => {
    setContextRestartError(null);
    setContextRestartNotice(null);
    try {
      const receipt = await chatApi.restartContext(chat.chatId, {
        operationId: intent.operationId,
        expectedRevision: intent.expectedRevision,
        expectedNativeSessionRef: intent.expectedNativeSessionRef,
        expectedDirectory: intent.expectedDirectory,
        unavailableInputId: intent.unavailableInputId
      });
      if (
        !validateContextRestartReceipt(receipt, {
          ...intent,
          unavailableExecutionId: intent.unavailableExecutionId
        })
      ) {
        updateContextRestartIntent(chat.chatId, intent.operationId, 'unknown');
        setContextRestartNotice(
          '重开回执与本地请求不一致；结果未确认，原操作已保留，不会自动重试。'
        );
        return;
      }
      const persisted = updateContextRestartIntent(
        chat.chatId,
        intent.operationId,
        'awaiting_readback',
        {
          unavailableExecutionId: receipt.unavailableExecutionId,
          boundarySequence: receipt.boundarySequence
        }
      );
      if (!persisted) {
        setContextRestartNotice(
          '回执已收到，但本页未能保存待核对状态；仍按原操作核对，不会自动重试。'
        );
      }
      await settleContextRestart(intent, receipt);
    } catch (error) {
      if (isDefiniteContextRestartRefusal(error)) {
        const cleared = clearContextRestartIntent(chat.chatId, intent.operationId);
        setContextRestartError(
          cleared
            ? contextRestartApiMessage(error)
            : `${contextRestartApiMessage(error)} 本地待定状态未能清除；请刷新后核对。`
        );
        await data.refresh().catch(() => undefined);
        return;
      }
      updateContextRestartIntent(chat.chatId, intent.operationId, 'unknown');
      setContextRestartNotice(
        '重新开始上下文结果未确认；原操作已保留，不会自动重试。可只读核对或显式重放原操作。'
      );
    }
  };

  const openContextRestart = async (): Promise<void> => {
    if (contextRestartBusyRef.current) return;
    if (getContextRestartIntent(chat.chatId) !== null) {
      setContextRestartError('已有一次重新开始上下文待核对；先核对或重放原操作。');
      return;
    }
    if (hasLocalChatWork()) {
      setContextRestartError('本页仍有未完成的提交或控制；先处理后才能重开。');
      return;
    }
    contextRestartBusyRef.current = true;
    setContextRestartBusy(true);
    setContextRestartError(null);
    setContextRestartNotice(null);
    try {
      const authority = await readContextRestartAuthority();
      if (hasLocalChatWork()) {
        setContextRestartError('本页仍有未完成的提交或控制；先处理后才能重开。');
        return;
      }
      const candidate = findContextRestartCandidate(
        authority.chat,
        authority.inputs,
        authority.records,
        { loaded: true }
      );
      if (candidate.status !== 'available') {
        setContextRestartError(contextRestartCandidateMessage(candidate.reason));
        return;
      }
      setContextRestartPlan(candidate.plan);
      setContextRestartOpen(true);
    } catch (error) {
      setContextRestartError(`无法读取聊天，未打开重开确认：${errorMessage(error)}`);
    } finally {
      contextRestartBusyRef.current = false;
      setContextRestartBusy(false);
    }
  };

  const confirmContextRestart = async (): Promise<void> => {
    if (contextRestartBusyRef.current) return;
    if (getContextRestartIntent(chat.chatId) !== null) {
      setContextRestartError('已有一次重新开始上下文待核对；不能开始第二次。');
      return;
    }
    const plan = contextRestartPlan;
    if (plan === null) return;
    if (hasLocalChatWork()) {
      failContextRestart('本页仍有未完成的提交或控制；未发送请求。');
      return;
    }
    if (typeof globalThis.crypto?.randomUUID !== 'function') {
      failContextRestart('浏览器无法生成操作 ID，未发送重开请求。');
      return;
    }
    contextRestartBusyRef.current = true;
    setContextRestartBusy(true);
    setContextRestartError(null);
    setContextRestartNotice(null);
    try {
      const authority = await readContextRestartAuthority();
      if (hasLocalChatWork()) {
        failContextRestart('本页仍有未完成的提交或控制；未发送请求。');
        return;
      }
      const candidate = findContextRestartCandidate(
        authority.chat,
        authority.inputs,
        authority.records,
        { loaded: true }
      );
      if (
        candidate.status !== 'available' ||
        !sameContextRestartPlan(plan, candidate.plan)
      ) {
        failContextRestart('聊天或原失败证据在确认前已变化；未发送请求。');
        return;
      }
      const intent: ContextRestartIntent = {
        ...candidate.plan,
        operationId: globalThis.crypto.randomUUID(),
        phase: 'submitting'
      };
      if (!setContextRestartIntent(intent)) {
        failContextRestart('无法保存重开操作状态，未发送请求。');
        return;
      }
      setContextRestartOpen(false);
      setContextRestartPlan(null);
      await sendContextRestart(intent);
    } catch (error) {
      failContextRestart(`确认前读取聊天失败，未发送请求：${errorMessage(error)}`);
    } finally {
      contextRestartBusyRef.current = false;
      setContextRestartBusy(false);
    }
  };

  const checkContextRestart = async (): Promise<void> => {
    const intent = getContextRestartIntent(chat.chatId);
    if (intent === null || contextRestartBusyRef.current) return;
    contextRestartBusyRef.current = true;
    setContextRestartBusy(true);
    setContextRestartError(null);
    try {
      await settleContextRestart(intent);
    } catch (error) {
      setContextRestartNotice(
        `只读核对失败：${errorMessage(error)}。原操作已保留，不会自动重试。`
      );
    } finally {
      contextRestartBusyRef.current = false;
      setContextRestartBusy(false);
    }
  };

  const replayContextRestart = async (): Promise<void> => {
    const intent = getContextRestartIntent(chat.chatId);
    if (
      intent === null ||
      contextRestartBusyRef.current ||
      (intent.phase !== 'unknown' && intent.phase !== 'awaiting_readback')
    ) {
      return;
    }
    if (
      sending ||
      pendingSubmission !== null ||
      localCommandBusy ||
      localCommandIntent !== null ||
      priorityBusy ||
      priorityIntent !== null ||
      stopping
    ) {
      setContextRestartError('当前有其他提交或控制操作在进行；不能重放原重开。');
      return;
    }
    contextRestartBusyRef.current = true;
    setContextRestartBusy(true);
    setContextRestartError(null);
    try {
      await sendContextRestart(intent);
    } finally {
      contextRestartBusyRef.current = false;
      setContextRestartBusy(false);
    }
  };

  const closeContextRestart = (): void => {
    if (contextRestartBusyRef.current) return;
    setContextRestartOpen(false);
    setContextRestartPlan(null);
    setContextRestartError(null);
  };

  const resume = async () => {
    if (getContextRestartIntent(chat.chatId) !== null) {
      setActionError('重新开始上下文待核对；先核对或重放原操作。');
      return;
    }
    if (contextRestartResumeBlockReason !== null) {
      setActionError(
        contextRestartResumeBlockReason === 'restart_required'
          ? '原会话不可恢复；先重新开始上下文，或稍后发送新消息。'
          : contextRestartResumeBlockReason === 'directory_first'
            ? '目录命令在最前面；先处理或撤回目录命令。'
            : '请先发送一条新消息，再继续队列。'
      );
      return;
    }
    setResuming(true);
    setActionError(null);
    try {
      await chatApi.resume(chat.chatId);
      await data.refresh();
    } catch (error) {
      setActionError(
        error instanceof ApiError &&
          error.reasonCode === 'context_restart_awaiting_input'
          ? '请先发送一条新消息，再继续队列。'
          : `继续队列失败：${errorMessage(error)}`
      );
    } finally {
      setResuming(false);
    }
  };

  const reconcile = async () => {
    setReconciling(true);
    setActionError(null);
    try {
      await chatApi.reconcile(chat.chatId);
      await data.refresh();
    } catch (error) {
      setActionError(`核对失败：${errorMessage(error)}`);
    } finally {
      setReconciling(false);
    }
  };

  const approve = async (
    turn: ChatTurn,
    decision: 'once' | 'reject',
    trigger: HTMLButtonElement
  ) => {
    const assistant = turn.assistant;
    const approval = assistant?.approval;
    if (!assistant || !approval) return;
    const currentChat = data.chat;
    const snapshot = executionModels[assistant.executionId];
    const targetCurrent =
      currentChat.status === 'active' &&
      currentChat.currentExecutionId === assistant.executionId &&
      currentChat.currentInputId === turn.input.inputId &&
      assistant.terminalOutcome === null &&
      !TERMINAL_EXECUTION_STATES.has(currentChat.currentExecutionState ?? '') &&
      !TERMINAL_EXECUTION_STATES.has(snapshot?.state ?? '') &&
      sameNativeSession(currentChat.nativeSessionRef, snapshot?.nativeSessionRef);
    if (!targetCurrent) {
      setActionError('审批已不在当前轮；不会从此处提交。');
      return;
    }
    const inputId = turn.input.inputId;
    const existing = getApprovalReplyIntent(
      currentChat.chatId,
      assistant.executionId,
      approval.requestId
    );
    if (existing !== null) {
      setActionError('该审批已有原决定和操作；请先核对原审批，不会用新 operation 切换决定。');
      return;
    }
    const operationId = crypto.randomUUID();
    const intent: ApprovalReplyIntent = {
      chatId: currentChat.chatId,
      inputId,
      executionId: assistant.executionId,
      requestId: approval.requestId,
      operationId,
      decision,
      phase: 'submitting'
    };
    if (!setApprovalReplyIntent(intent)) {
      setActionError('本页无法持久保存审批意图；未发送审批请求。');
      return;
    }
    const key = `${currentChat.chatId}:${assistant.executionId}:${approval.requestId}`;
    approvalFocusRef.current = {
      key,
      chatId: currentChat.chatId,
      inputId,
      executionId: assistant.executionId,
      requestId: approval.requestId,
      operationId,
      element: trigger
    };
    setActionError(null);
    let nextPhase: 'accepted' | 'unknown' | null = null;
    try {
      const receipt = await chatApi.replyApproval(currentChat.chatId, approval.requestId, {
        operationId,
        executionId: assistant.executionId,
        expectedCurrentInputId: inputId,
        decision
      });
      if (matchesApprovalReplyReceipt(receipt, intent)) {
        nextPhase = receipt.status;
      } else {
        nextPhase = 'unknown';
        setActionError('审批回执与原始身份不一致；结果未确认，不会自动重试。');
      }
    } catch (error) {
      if (
        error instanceof ApiError &&
        isDefiniteApprovalRefusal(error.status, error.reasonCode)
      ) {
        updateApprovalReplyIntent(
          currentChat.chatId,
          assistant.executionId,
          approval.requestId,
          operationId,
          'refused',
          error.reasonCode
        );
      } else {
        nextPhase = 'unknown';
      }
    }
    if (nextPhase !== null) {
      const persisted = updateApprovalReplyIntent(
        currentChat.chatId,
        assistant.executionId,
        approval.requestId,
        operationId,
        nextPhase
      );
      if (!persisted && nextPhase === 'accepted') {
        const still = getApprovalReplyIntent(
          currentChat.chatId,
          assistant.executionId,
          approval.requestId
        );
        const observed = approvalStatusFor(
          recordsRef.current,
          assistant.executionId,
          approval.requestId
        );
        if (still === null && (observed === 'replied' || observed === 'rejected')) {
          // An authoritative outcome arrived before the 202; nothing to persist.
        } else if (still === null) {
          setActionError('审批已提交，但本页无法确认原等待状态；不会自动重试。');
        } else {
          setActionError('审批已受理，但本页未能保存等待状态；刷新后将只读核对。');
        }
      }
    }
    try {
      await data.refresh();
    } catch {
      // The original intent remains the only safe source for read-only checking.
    }
  };

  const checkApproval = async (intent: ApprovalReplyIntent) => {
    const key = `${intent.chatId}:${intent.executionId}:${intent.requestId}`;
    setCheckingApprovalKey(key);
    setActionError(null);
    try {
      await data.refresh();
      await chatApi.getExecution(intent.executionId).catch(() => undefined);
    } catch (error) {
      setActionError(`核对审批状态失败：${errorMessage(error)}`);
    } finally {
      setCheckingApprovalKey(null);
    }
  };

  const editPending = async (input: ChatInput, text: string) => {
    setPendingBusy(input.inputId);
    try {
      await chatApi.editInput(chat.chatId, input.inputId, {
        expectedRevision: input.revision,
        text
      });
      await data.refresh();
    } finally {
      setPendingBusy(null);
    }
  };

  const withdrawPending = async (input: ChatInput): Promise<boolean> => {
    setPendingBusy(input.inputId);
    try {
      await chatApi.withdrawInput(chat.chatId, input.inputId, input.revision);
      await data.refresh();
      return true;
    } catch (error) {
      setActionError(`撤回失败：${errorMessage(error)}`);
      return false;
    } finally {
      setPendingBusy(null);
    }
  };

  const withdrawPendingAndFill = async (input: ChatInput) => {
    const ok = await withdrawPending(input);
    if (!ok) return;
    const current = loadChatDraft(chat.chatId);
    const nextText =
      current.text.trim() === ''
        ? input.text
        : input.text.trim() === ''
          ? current.text
          : `${current.text}\n\n${input.text}`;
    const nextRefs: ChatProjectRef[] = [...current.projectRefs];
    for (const ref of input.projectRefs ?? []) {
      const candidate: ChatProjectRef = {
        relativePath: ref.relativePath,
        ...(ref.lineStart === undefined
          ? {}
          : { lineStart: ref.lineStart, lineEnd: ref.lineEnd })
      };
      if (
        !nextRefs.some(
          (entry) =>
            entry.relativePath === candidate.relativePath &&
            entry.lineStart === candidate.lineStart &&
            entry.lineEnd === candidate.lineEnd
        )
      ) {
        nextRefs.push(candidate);
      }
    }
    const floor = getPendingSubmission(chat.chatId)?.draftRevision ?? 0;
    const stored = updateChatDraft(
      chat.chatId,
      nextText,
      nextRefs,
      floor,
      current.attachments,
      undefined,
      current.pastedBlocks ?? []
    );
    draftRevisionRef.current = stored.revision;
    setDraft(stored.text);
    setDraftRefs(stored.projectRefs);
    setDraftPastedBlocks(stored.pastedBlocks ?? []);
    setDraftUnsaved(!isChatDraftPersisted(chat.chatId));
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  };

  const hasChatWriteInFlight = (): boolean =>
    sending ||
    pendingSubmission !== null ||
    localCommandBusy ||
    localCommandIntent !== null ||
    priorityBusy ||
    priorityIntent !== null ||
    stopping ||
    compacting ||
    permissionBusy ||
    contextRestartBusy ||
    contextRestartIntent !== null;

  const roleSwitchErrorMessage = (error: unknown): string => {
    if (error instanceof ApiError) {
      const messages: Readonly<Record<string, string>> = {
        chat_archived: '该聊天已归档，不能更换智能体。',
        revision_conflict: '聊天版本已变化，请核对后重新选择。',
        queue_paused: '队列已暂停，先恢复队列再更换。',
        same_role: '该聊天已经使用这个智能体。',
        chat_busy: '聊天当前有输入或执行占用，首轮前才能更换。',
        role_not_found: '目标智能体不存在。',
        role_not_runnable: '目标智能体当前不可运行。',
        runtime_incompatible: '目标智能体与当前运行安装不一致。',
        operation_conflict: '该操作已用于另一次提交，不能复用。',
        chat_not_found: '聊天不存在或已不可访问。',
        invalid_request: '请求格式无效。'
      };
      return messages[error.reasonCode] ?? `更换失败：${error.message}`;
    }
    return `更换失败：${errorMessage(error)}`;
  };

  const isDefiniteRoleSwitchRefusal = (error: unknown): boolean => {
    if (!(error instanceof ApiError)) return false;
    // Match only the exact HTTP status produced by the Chat route for each
    // backend reason code. A proxy or layered error with the same code but a
    // different status must stay pending instead of unlocking the Chat.
    const definite: Readonly<Record<string, number>> = {
      invalid_request: 400,
      chat_not_found: 404,
      role_not_found: 404,
      chat_archived: 409,
      revision_conflict: 409,
      queue_paused: 409,
      same_role: 409,
      chat_busy: 409,
      queue_not_empty: 409,
      unknown_pending: 409,
      control_pending: 409,
      input_in_flight: 409,
      role_switch_session_unverified: 409,
      role_not_runnable: 409,
      role_archived: 409,
      runtime_incompatible: 409,
      operation_conflict: 409
    };
    return definite[error.reasonCode] === error.status;
  };

  const validRoleSwitchReceipt = (
    receipt: ChatRoleSwitchReceipt,
    intent: RoleSwitchIntent
  ): boolean =>
    receipt.operationId === intent.operationId &&
    receipt.chatId === chat.chatId &&
    (receipt.status === 'accepted' || receipt.status === 'duplicate') &&
    receipt.fromRoleId === intent.fromRoleId &&
    receipt.toRoleId === intent.toRoleId &&
    receipt.runtimeId === intent.runtimeId &&
    Number.isSafeInteger(receipt.revision) &&
    receipt.revision === intent.expectedRevision + 1;

  const readRoleSwitchAuthority = async (
    intent: RoleSwitchIntent,
    receipt?: ChatRoleSwitchReceipt
  ): Promise<'settled' | 'pending' | 'stale'> => {
    roleSwitchReadRef.current?.abort();
    const controller = new AbortController();
    roleSwitchReadRef.current = controller;
    try {
      const [nextChat, nextRecords] = await Promise.all([
        chatApi.getChat(chat.chatId),
        receipt === undefined
          ? listAllRecords(chat.chatId, controller.signal)
          : Promise.resolve([] as readonly ChatRecord[])
      ]);
      if (controller.signal.aborted || !mountedRef.current || activeChatIdRef.current !== chat.chatId) {
        return 'stale';
      }
      if (
        nextChat.chatId !== chat.chatId ||
        !Number.isSafeInteger(nextChat.revision) ||
        nextChat.revision < 1
      ) {
        throw new Error('role_switch_chat_invalid');
      }
      let requiredRevision = receipt?.revision;
      if (
        requiredRevision === undefined &&
        intent.receiptRevision !== undefined &&
        intent.receiptRevision === intent.expectedRevision + 1
      ) {
        requiredRevision = intent.receiptRevision;
      }
      if (requiredRevision === undefined) {
        const match = findRoleSwitchRecord(nextRecords, {
          chatId: chat.chatId,
          operationId: intent.operationId,
          fromRoleId: intent.fromRoleId,
          toRoleId: intent.toRoleId,
          runtimeId: intent.runtimeId,
          expectedRevision: intent.expectedRevision
        });
        if (match === undefined) return 'pending';
        requiredRevision = match.revision;
      }
      // The data hook owns Chat id/lifecycle/revision ordering. A late or
      // lower GET cannot overwrite a newer applied Chat or the App projection.
      const effective = data.applyAuthoritativeChat(nextChat).chat;
      if (
        effective.chatId !== chat.chatId ||
        !Number.isSafeInteger(effective.revision) ||
        effective.revision < 1
      ) {
        throw new Error('role_switch_chat_invalid');
      }
      if (effective.revision < requiredRevision) return 'pending';
      if (
        effective.revision === requiredRevision &&
        effective.roleId !== intent.toRoleId
      ) {
        return 'pending';
      }
      if (!clearRoleSwitchIntent(chat.chatId, intent.operationId)) {
        setRoleSwitchError('已核对聊天，但本地待定状态未能清除；请刷新后核对。');
        return 'pending';
      }
      const activeName =
        roles.find((candidate) => candidate.roleId === effective.roleId)?.name ??
        '聊天当前智能体';
      setRoleSwitchError(null);
      setRoleSwitchNotice(`已更新为 ${activeName}。`);
      setRoleSwitchRetryTargetId(undefined);
      setRoleSwitchInitialTargetId(undefined);
      setRolePickerOpen(false);
      return 'settled';
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return 'stale';
      throw error;
    }
  };

  const openRolePicker = async (
    initialTargetId?: string,
    fromMenu = false,
    trigger?: HTMLElement
  ): Promise<void> => {
    if (roleSwitchBusyRef.current || roleSwitchIntent !== null) return;
    if (settingsOpen) {
      setRoleSwitchNotice('先关闭本轮设置，再更换智能体。');
      return;
    }
    const requestId = ++rolePickerOpenSeqRef.current;
    rolePickerOpenCleanupRef.current?.();
    rolePickerOpenModeRef.current = fromMenu ? 'menu' : 'retry';
    const active =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement
        ? document.activeElement
        : null;
    const anchor = trigger ?? active;
    const cancel = (): void => {
      if (rolePickerOpenSeqRef.current === requestId) {
        cancelRolePickerOpen();
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') cancel();
    };
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Node) {
        if (anchor?.contains(target) || menuRef.current?.contains(target)) return;
      }
      cancel();
    };
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (target instanceof Node) {
        if (anchor?.contains(target) || menuRef.current?.contains(target)) return;
      }
      cancel();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('focusin', onFocusIn, true);
    const cleanup = (): void => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('focusin', onFocusIn, true);
    };
    rolePickerOpenCleanupRef.current = cleanup;
    const dispose = (): void => {
      cleanup();
      if (rolePickerOpenCleanupRef.current === cleanup) {
        rolePickerOpenCleanupRef.current = null;
      }
      if (rolePickerOpenSeqRef.current === requestId) {
        rolePickerOpenModeRef.current = null;
      }
    };
    try {
      const nextChat = await chatApi.getChat(chat.chatId);
      if (!mountedRef.current || activeChatIdRef.current !== chat.chatId) return;
      if (requestId !== rolePickerOpenSeqRef.current) return;
      if (fromMenu && !menuOpenRef.current) return;
      if (settingsOpenRef.current) return;
      if (
        nextChat.chatId !== chat.chatId ||
        !Number.isSafeInteger(nextChat.revision) ||
        nextChat.revision < 1
      ) {
        throw new Error('role_switch_chat_invalid');
      }
      const current = data.applyAuthoritativeChat(nextChat).chat;
      if (current.status !== 'active') {
        setRoleSwitchNotice('该聊天已归档，不能更换智能体。');
        return;
      }
      roleSwitchOpenSnapshotRef.current = {
        chatId: current.chatId,
        revision: current.revision,
        fromRoleId: current.roleId
      };
      roleSwitchTargetSnapshotRef.current = null;
      dispose();
      setRoleSwitchInitialTargetId(initialTargetId);
      setRoleSwitchError(null);
      setRoleSwitchNotice(null);
      setRolePickerOpen(true);
      setMenuOpen(false);
    } catch (error) {
      if (requestId !== rolePickerOpenSeqRef.current) return;
      setRoleSwitchNotice(`无法读取聊天，未打开选择：${errorMessage(error)}`);
    } finally {
      dispose();
    }
  };

  const selectRoleSwitchTarget = (target: RoleSummary | undefined): void => {
    if (target === undefined) {
      roleSwitchTargetSnapshotRef.current = null;
      return;
    }
    const config = configs.find(
      (candidate) => candidate.runtimeConfigId === target.runtimeConfigId
    );
    roleSwitchTargetSnapshotRef.current = {
      roleId: target.roleId,
      revision: target.revision,
      runtimeId: config?.runtimeId ?? ''
    };
  };

  const closeRolePicker = (): void => {
    setRolePickerOpen(false);
    setRoleSwitchError(null);
    setRoleSwitchInitialTargetId(undefined);
    roleSwitchOpenSnapshotRef.current = null;
    roleSwitchTargetSnapshotRef.current = null;
  };

  const confirmRoleSwitch = async (target: RoleSummary): Promise<boolean> => {
    if (roleSwitchBusyRef.current) return false;
    if (roleSwitchIntent !== null) {
      setRoleSwitchError('已有一次更换待核对；先核对原操作，不能开始新操作。');
      return false;
    }
    if (hasChatWriteInFlight()) {
      setRoleSwitchError('当前有提交或控制操作在进行；稍后再更换。');
      return false;
    }
    const snapshot = roleSwitchOpenSnapshotRef.current;
    const targetSnapshot = roleSwitchTargetSnapshotRef.current;
    if (snapshot === null || targetSnapshot === null) {
      setRoleSwitchError('请重新选择目标智能体。');
      return false;
    }
    if (
      data.chat.chatId !== snapshot.chatId ||
      data.chat.revision !== snapshot.revision ||
      data.chat.roleId !== snapshot.fromRoleId
    ) {
      setRoleSwitchError('聊天在面板打开后已变化；请关闭后重新选择，未发送请求。');
      return false;
    }
    if (
      target.roleId !== targetSnapshot.roleId ||
      target.revision !== targetSnapshot.revision
    ) {
      setRoleSwitchError('目标智能体在面板打开后已变化；请重新选择，未发送请求。');
      return false;
    }
    const targetConfig = configs.find(
      (candidate) => candidate.runtimeConfigId === target.runtimeConfigId
    );
    if (!targetConfig?.runtimeId || targetConfig.runtimeId !== targetSnapshot.runtimeId) {
      setRoleSwitchError('目标智能体的运行环境在面板打开后已变化；请重新选择，未发送请求。');
      return false;
    }
    const currentRole = roles.find((candidate) => candidate.roleId === data.chat.roleId) ?? role;
    const eligibility = roleSwitchEligibility(
      data.chat,
      currentRole,
      roles,
      configs,
      data.inputs
    );
    if (
      !eligibility.allowed ||
      !eligibility.candidates.some(
        (candidate) =>
          candidate.roleId === target.roleId &&
          candidate.revision === targetSnapshot.revision
      )
    ) {
      setRoleSwitchError(eligibility.reason ?? '目标智能体已不可选，请重新选择。');
      return false;
    }
    if (typeof globalThis.crypto?.randomUUID !== 'function') {
      setRoleSwitchError('浏览器无法生成操作 ID，未发送切换。');
      return false;
    }
    const intent: RoleSwitchIntent = {
      chatId: chat.chatId,
      operationId: globalThis.crypto.randomUUID(),
      expectedRevision: snapshot.revision,
      fromRoleId: snapshot.fromRoleId,
      toRoleId: target.roleId,
      runtimeId: targetConfig.runtimeId,
      phase: 'submitting'
    };
    if (!setRoleSwitchIntent(intent)) {
      setRoleSwitchError('无法保存切换待定状态，未发送请求。');
      return false;
    }
    // Once persisted, the operation must leave the modal so drafts, local
    // commands, Stop and navigation remain usable while the result is pending.
    setRolePickerOpen(false);
    setRoleSwitchInitialTargetId(undefined);
    roleSwitchBusyRef.current = true;
    setRoleSwitchBusy(true);
    setRoleSwitchError(null);
    setRoleSwitchNotice(null);
    let receipt: ChatRoleSwitchReceipt;
    try {
      receipt = await chatApi.switchChatRole(chat.chatId, {
        operationId: intent.operationId,
        expectedRevision: intent.expectedRevision,
        roleId: intent.toRoleId
      });
    } catch (error) {
      if (!mountedRef.current || activeChatIdRef.current !== chat.chatId) return false;
      if (isDefiniteRoleSwitchRefusal(error)) {
        if (clearRoleSwitchIntent(chat.chatId, intent.operationId)) {
          setRoleSwitchError(roleSwitchErrorMessage(error));
          setRoleSwitchRetryTargetId(target.roleId);
        } else {
          setRoleSwitchError(
            `${roleSwitchErrorMessage(error)} 本地待定状态未能清除；请刷新后核对。`
          );
        }
        return false;
      }
      updateRoleSwitchIntent(chat.chatId, intent.operationId, 'unknown');
      setRoleSwitchNotice(
        '切换结果未确认；原操作已保留，不会自动重试。可只读核对或显式重放。'
      );
      try {
        const outcome = await readRoleSwitchAuthority({
          ...intent,
          phase: 'unknown'
        });
        if (outcome === 'pending') {
          setRoleSwitchNotice(
            '切换结果未确认，权威回读也尚未结算；原操作保留，输入暂不可发送。'
          );
        }
      } catch {
        setRoleSwitchNotice(
          '切换结果未确认，只读核对也暂时失败；原操作保留，输入暂不可发送。'
        );
      }
      return true;
    } finally {
      if (mountedRef.current && activeChatIdRef.current === chat.chatId) {
        roleSwitchBusyRef.current = false;
        setRoleSwitchBusy(false);
      }
    }
    if (!mountedRef.current || activeChatIdRef.current !== chat.chatId) return false;
    if (!validRoleSwitchReceipt(receipt, intent)) {
      updateRoleSwitchIntent(chat.chatId, intent.operationId, 'unknown');
      setRoleSwitchNotice(
        '切换回执与本地操作不一致，结果未确认；原操作已保留，只能只读核对或显式重放。'
      );
      return true;
    }
    updateRoleSwitchIntent(
      chat.chatId,
      intent.operationId,
      'awaiting_readback',
      receipt.revision
    );
    try {
      const outcome = await readRoleSwitchAuthority(intent, receipt);
      if (outcome === 'pending') {
        setRoleSwitchNotice(
          '切换回执已收到，但权威聊天回读尚未确认；输入暂不可发送，请核对原切换。'
        );
      }
    } catch (error) {
      setRoleSwitchNotice(
        `切换回执已收到，但权威回读失败：${errorMessage(error)}。输入暂不可发送，原操作保留。`
      );
    }
    return true;
  };

  const checkRoleSwitch = async (): Promise<void> => {
    if (roleSwitchIntent === null || roleSwitchBusyRef.current) return;
    roleSwitchBusyRef.current = true;
    setRoleSwitchBusy(true);
    setRoleSwitchError(null);
    try {
      const intent = roleSwitchIntent;
      const outcome = await readRoleSwitchAuthority(intent);
      if (outcome === 'pending' && mountedRef.current) {
        setRoleSwitchNotice(
          '权威回读尚未确认原切换；原操作保留，不会替换操作 ID 或自动重发。'
        );
      }
    } catch (error) {
      if (mountedRef.current) {
        setRoleSwitchNotice(
          `只读核对失败：${errorMessage(error)}。原操作保留，输入暂不可发送。`
        );
      }
    } finally {
      if (mountedRef.current && activeChatIdRef.current === chat.chatId) {
        roleSwitchBusyRef.current = false;
        setRoleSwitchBusy(false);
      }
    }
  };

  const replayRoleSwitch = async (): Promise<void> => {
    if (roleSwitchIntent === null || roleSwitchBusyRef.current) return;
    const replayable =
      roleSwitchIntent.phase === 'unknown' ||
      roleSwitchIntent.phase === 'awaiting_readback' ||
      (roleSwitchIntent.phase === 'submitting' && !roleSwitchBusyRef.current);
    if (!replayable) return;
    if (hasChatWriteInFlight()) {
      setRoleSwitchNotice('当前有提交或控制操作在进行；不能重放原切换。');
      return;
    }
    const intent = roleSwitchIntent;
    if (intent.phase === 'submitting') {
      updateRoleSwitchIntent(chat.chatId, intent.operationId, 'unknown');
    }
    roleSwitchBusyRef.current = true;
    setRoleSwitchBusy(true);
    setRoleSwitchError(null);
    try {
      const receipt = await chatApi.switchChatRole(chat.chatId, {
        operationId: intent.operationId,
        expectedRevision: intent.expectedRevision,
        roleId: intent.toRoleId
      });
      if (!mountedRef.current || activeChatIdRef.current !== chat.chatId) return;
      if (!validRoleSwitchReceipt(receipt, intent)) {
        setRoleSwitchNotice(
          '重放回执与本地操作不一致，结果仍未确认；原操作保留，不会新建 ID。'
        );
        return;
      }
      updateRoleSwitchIntent(
        chat.chatId,
        intent.operationId,
        'awaiting_readback',
        receipt.revision
      );
      try {
        const outcome = await readRoleSwitchAuthority(intent, receipt);
        if (outcome === 'pending') {
          setRoleSwitchNotice('重放回执已收到，但权威回读尚未确认；输入暂不可发送。');
        }
      } catch (error) {
        setRoleSwitchNotice(
          `重放回执已收到，但权威回读失败：${errorMessage(error)}。原操作保留。`
        );
      }
    } catch (error) {
      if (mountedRef.current) {
        if (isDefiniteRoleSwitchRefusal(error)) {
          if (clearRoleSwitchIntent(chat.chatId, intent.operationId)) {
            setRoleSwitchNotice(null);
            setRoleSwitchError(roleSwitchErrorMessage(error));
          } else {
            setRoleSwitchError(
              `${roleSwitchErrorMessage(error)} 本地待定状态未能清除；请刷新后核对。`
            );
          }
          return;
        }
        setRoleSwitchNotice(
          `重放未确认：${errorMessage(error)}。原操作保留，不会自动重试或换 ID。`
        );
      }
    } finally {
      if (mountedRef.current && activeChatIdRef.current === chat.chatId) {
        roleSwitchBusyRef.current = false;
        setRoleSwitchBusy(false);
      }
    }
  };

  const turnBusyForDirSwitch =
    running ||
    stopping ||
    priorityBusy ||
    priorityIntent !== null ||
    (activeTurn &&
      (currentState === undefined ||
        !['succeeded', 'failed', 'interrupted'].includes(currentState)));
  const dirSwitchBlockedReason = archived
    ? '归档聊天不能切换工作区目录。'
    : compacting
      ? '正在压缩上下文，请稍候再切换工作区目录。'
      : permissionBusy
        ? '正在更新权限模式，请稍候再切换工作区目录。'
        : contextRestartBusy || contextRestartIntent !== null
          ? '重新开始上下文待核对，暂不能切换工作区目录。'
          : roleSwitchBusy || roleSwitchIntent !== null
            ? '更换智能体待核对，暂不能切换工作区目录。'
            : pendingSubmission !== null
              ? '仍有待确认的输入提交，请先核对原提交后再切换目录。'
              : sending || localCommandBusy
                ? '当前有输入正在发送，请稍候再切换目录。'
                : turnBusyForDirSwitch
                  ? '当前对话正在执行中，请等待本轮结束后切换目录。'
                  : draftRefs.length > 0 || draftAttachments.length > 0
                    ? '草稿中包含未清空的 @ 引用或附件，请先发送或移除后再切换目录。'
                    : null;

  const setChatDirectoryDirect = async (directory: string): Promise<boolean> => {
    if (dirSwitchBlockedReason !== null || directorySwitchBusy) return false;
    const targetChatId = data.chat.chatId;
    setDirectorySwitchBusy(true);
    setActionError(null);
    try {
      const receipt = await chatApi.setChatDirectory(targetChatId, {
        operationId: crypto.randomUUID(),
        directory
      });
      if (!mountedRef.current || activeChatIdRef.current !== targetChatId) return false;
      const applied = data.applyAuthoritativeChat(receipt.chat);
      onChatChanged(applied.chat);
      if (receipt.changed) {
        setWorkspaceRefreshToken((token) => token + 1);
        void fetchWorkspaceSummary();
      }
      await data.refresh().catch(() => undefined);
      return true;
    } catch (error) {
      if (!mountedRef.current || activeChatIdRef.current !== targetChatId) return false;
      setActionError(`切换工作区目录失败：${errorMessage(error)}`);
      return false;
    } finally {
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        setDirectorySwitchBusy(false);
      }
    }
  };

  const activeContextUsage = useMemo(
    () => activeContextUsageFromRecords(visibleRecords, data.chat.chatId),
    [visibleRecords, data.chat.chatId]
  );
  const headerRuntime = authoritativeActiveRuntime ?? activeRuntime;
  const effectivePermissionMode: ExecutionPermissionMode =
    data.chat.settings.permissionMode ?? role?.permissionMode ?? 'full-access';
  const permissionModeIsOverride = data.chat.settings.permissionMode !== undefined;
  const permissionSupportedModes = useMemo(
    () => resolveSupportedPermissionModes(headerRuntime),
    [headerRuntime]
  );
  const permissionDisabledReason = archived
    ? '归档聊天不能修改权限模式。'
    : compacting
      ? '正在压缩上下文，暂不能修改权限模式。'
      : contextRestartBusy || contextRestartIntent !== null
        ? '重新开始上下文待核对，暂不能修改权限模式。'
        : roleSwitchBusy || roleSwitchIntent !== null
          ? '更换智能体待核对，暂不能修改权限模式。'
          : null;

  const handlePermissionModeChange = async (
    mode: ExecutionPermissionMode | null
  ): Promise<void> => {
    if (permissionBusyRef.current || permissionDisabledReason !== null) return;
    const targetChatId = data.chat.chatId;
    const seq = ++permissionUpdateSeqRef.current;
    permissionBusyRef.current = true;
    setPermissionBusy(true);
    setActionError(null);
    try {
      const updated = await chatApi.updateSettings(targetChatId, {
        expectedRevision: data.chat.revision,
        permissionMode: mode
      });
      if (
        mountedRef.current &&
        activeChatIdRef.current === targetChatId &&
        permissionUpdateSeqRef.current === seq
      ) {
        data.applyAuthoritativeChat(updated);
      }
    } catch (error) {
      if (
        mountedRef.current &&
        activeChatIdRef.current === targetChatId &&
        permissionUpdateSeqRef.current === seq
      ) {
        if (error instanceof ApiError) {
          setActionError(reasonLabel(error.reasonCode) ?? error.message);
        } else {
          setActionError(`权限模式更新失败：${errorMessage(error)}`);
        }
      }
    } finally {
      if (
        mountedRef.current &&
        activeChatIdRef.current === targetChatId &&
        permissionUpdateSeqRef.current === seq
      ) {
        permissionBusyRef.current = false;
        setPermissionBusy(false);
      }
    }
  };

  const applyModelEffort = async (patch: {
    readonly model?: ModelSelection | null;
    readonly thinking?: ThinkingSelection | null;
  }): Promise<void> => {
    if (
      modelEffortBusyRef.current ||
      roleSwitchIntent !== null ||
      contextRestartIntent !== null
    ) {
      return;
    }
    const targetChatId = data.chat.chatId;
    const config = configs.find(
      (item) => item.runtimeConfigId === role?.runtimeConfigId
    );
    const roleModel = role?.model ?? config?.model;
    const nativeModels =
      headerRuntime === undefined
        ? []
        : runtimeStatuses[headerRuntime.runtimeId]?.models ?? [];
    const currentModel = data.chat.settings.model;
    const currentThinking = data.chat.settings.thinking;
    const nextModel =
      patch.model === undefined ? currentModel : patch.model ?? undefined;
    const targetModel = nextModel ?? roleModel;
    const targetNative =
      targetModel === undefined
        ? undefined
        : nativeModels.find(
            (model) =>
              model.providerId === targetModel.providerId &&
              model.modelId === targetModel.modelId
          );
    let nextThinking =
      patch.thinking === undefined ? currentThinking : patch.thinking ?? undefined;
    let thinkingChanged = patch.thinking !== undefined;
    if (
      patch.model !== undefined &&
      nextThinking !== undefined &&
      targetNative !== undefined
    ) {
      const supported = new Set(targetNative.efforts ?? []);
      if (targetNative.defaultEffort !== undefined) supported.add(targetNative.defaultEffort);
      if (!supported.has(nextThinking.variant)) {
        nextThinking =
          targetNative.defaultEffort !== undefined
            ? { variant: targetNative.defaultEffort }
            : undefined;
        thinkingChanged = true;
      }
    }
    if (patch.model === undefined && !thinkingChanged) return;
    const body: {
      expectedRevision: number;
      model?: ModelSelection | null;
      thinking?: ThinkingSelection | null;
    } = { expectedRevision: data.chat.revision };
    if (patch.model !== undefined) body.model = patch.model;
    if (thinkingChanged) body.thinking = nextThinking ?? null;
    modelEffortBusyRef.current = true;
    setModelEffortBusy(true);
    setModelEffortError(null);
    try {
      const updated = await chatApi.updateSettings(targetChatId, body);
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        data.applyAuthoritativeChat(updated);
        onChatChanged(updated);
      }
    } catch (error) {
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        setModelEffortError(
          error instanceof ApiError
            ? reasonLabel(error.reasonCode) ?? error.message
            : `模型/思考更新失败：${errorMessage(error)}`
        );
      }
    } finally {
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        modelEffortBusyRef.current = false;
        setModelEffortBusy(false);
      }
    }
  };

  const openComposerRolePopover = (): void => {
    roleSwitchOpenSnapshotRef.current = {
      chatId: data.chat.chatId,
      revision: data.chat.revision,
      fromRoleId: data.chat.roleId
    };
    roleSwitchTargetSnapshotRef.current = null;
    setRoleSwitchError(null);
  };

  const confirmComposerRoleSwitch = (target: RoleSummary): Promise<boolean> =>
    confirmRoleSwitch(target);

  const hasOpenServerInput = data.inputs.some((input) =>
    ['pending', 'preparing', 'accepted', 'waiting', 'running', 'unknown'].includes(
      input.status
    )
  );
  const hasServerChatOccupancy =
    data.chat.currentInputId !== undefined ||
    data.chat.currentExecutionId !== undefined ||
    data.chat.currentExecutionState !== undefined ||
    hasOpenServerInput;
  const manualCompactionCap = headerRuntime?.capabilities?.manualCompaction;
  const manualCompactionSupported = manualCompactionCap?.status === 'supported';
  const manualCompactionDisabledReason = archived
    ? '归档聊天不能压缩上下文。'
    : !manualCompactionSupported
      ? '当前运行时不支持手动压缩'
      : data.chat.nativeSessionRef === undefined
        ? '发送首轮消息后可压缩上下文'
        : compacting
          ? '正在压缩上下文…'
          : permissionBusy
            ? '正在更新权限模式，请稍候再压缩。'
            : contextRestartBusy || contextRestartIntent !== null
              ? '重新开始上下文待核对，暂不能压缩上下文。'
              : roleSwitchBusy || roleSwitchIntent !== null
                ? '更换智能体待核对，暂不能压缩上下文。'
                : running || turnBusyForDirSwitch || hasServerChatOccupancy
                  ? '当前轮或排队控制尚未完成，请等待结束后再压缩上下文。'
                  : hasChatWriteInFlight()
                    ? '当前有控制或消息提交在进行，请稍后再压缩。'
                    : null;

  const handleCompactContext = async (): Promise<void> => {
    if (compactingRef.current || manualCompactionDisabledReason !== null) return;
    if (typeof globalThis.crypto?.randomUUID !== 'function') {
      setCompactionError('浏览器不支持加密随机标识，未发起上下文压缩。');
      return;
    }
    const targetChatId = data.chat.chatId;
    const operationId = globalThis.crypto.randomUUID();
    compactingRef.current = true;
    setCompacting(true);
    setCompactionError(null);
    try {
      const receipt = await chatApi.compactChat(targetChatId, operationId);
      if (!mountedRef.current || activeChatIdRef.current !== targetChatId) return;
      if (receipt.status === 'unconfirmed') {
        setCompactionError(
          reasonLabel(receipt.reasonCode) ??
            `上下文压缩结果未确认（${receipt.reasonCode ?? 'compaction_unconfirmed'}），历史消息已完整保留。`
        );
      }
      await data.refresh().catch(() => undefined);
    } catch (error) {
      if (!mountedRef.current || activeChatIdRef.current !== targetChatId) return;
      if (error instanceof ApiError) {
        setCompactionError(reasonLabel(error.reasonCode) ?? error.message);
      } else {
        setCompactionError(`上下文压缩失败：${errorMessage(error)}`);
      }
      await data.refresh().catch(() => undefined);
    } finally {
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        compactingRef.current = false;
        setCompacting(false);
      }
    }
  };

  const toggleWorkspaceFilesPanel = () => {
    if (!workspaceDrawerOpen) {
      setWorkspaceDrawerOpen(true);
      return;
    }
    closeWorkspaceDrawer(false);
  };

  const triggerSlashFromWelcome = () => {
    if (archived) return;
    if (draft === '' || draft.trimStart().startsWith('/')) {
      updateDraft('/');
    }
    composerTextareaRef.current?.focus();
  };

  const triggerAtMentionFromWelcome = () => {
    if (archived) return;
    const next = draft === '' ? '@' : /\s$/.test(draft) ? `${draft}@` : `${draft} @`;
    updateDraft(next);
    void ensureMentionCandidates();
    window.requestAnimationFrame(() => {
      const box = composerTextareaRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange?.(next.length, next.length);
    });
  };

  const editAndResend = (input: ChatInput) => {
    const parsedSkill = parseFormattedSkillMessage(input.text);
    const body = parsedSkill === null ? input.text : parsedSkill.body;
    const extractedShare = extractStagedShareDraftFromMessage(body, chat.chatId);
    if (extractedShare !== null) {
      setStagedShareDraft(extractedShare.draft);
      updateDraft(extractedShare.trailingNote);
    } else {
      updateDraft(body);
    }
    updateProjectRefs(
      (input.projectRefs ?? []).map((ref) => ({
        relativePath: ref.relativePath,
        ...(ref.lineStart === undefined
          ? {}
          : { lineStart: ref.lineStart, lineEnd: ref.lineEnd })
      }))
    );
    updateActiveSkill(parsedSkill === null ? null : parsedSkill.skillName);
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  };

  const retryTurn = (input: ChatInput) => {
    const refs: ChatProjectRef[] = (input.projectRefs ?? []).map((ref) => ({
      relativePath: ref.relativePath,
      ...(ref.lineStart === undefined ? {} : { lineStart: ref.lineStart, lineEnd: ref.lineEnd })
    }));
    void send(input.text, refs, { preserveDraft: true });
  };

  const forkTurn = (turnIndex: number) => {
    const summary = timeline.turns
      .slice(0, turnIndex + 1)
      .map((turn, index) => {
        const user = formatShareSidebarFirstMessage(turn.input.text)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180);
        const assistant = turn.assistant?.text.replace(/\s+/g, ' ').trim().slice(0, 320);
        return `第 ${index + 1} 轮用户：${user}${assistant ? `\n助手：${assistant}` : ''}`;
      })
      .join('\n\n');
    updateChatDraft(
      NEW_CHAT_DRAFT_KEY,
      `以下是截至第 ${turnIndex + 1} 轮的对话上下文摘要，请继续：\n\n${summary}`
    );
    saveNewChatDraftMeta({
      roleId: data.chat.roleId,
      ...(data.chat.directory === undefined ? {} : { directory: data.chat.directory })
    });
    onStartNewChat?.();
  };

  const quoteSelectedText = (text: string) => {
    updateQuotedText(text);
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  };

  const openWorkspaceFile = (target: WorkspaceFileTarget) => {
    setWorkspaceTab('tree');
    setWorkspaceFileTarget(target);
    setWorkspaceDrawerOpen(true);
  };

  useEffect(() => {
    if (uiCommandCursorRef.current.chatId !== chat.chatId) {
      uiCommandCursorRef.current = {
        chatId: chat.chatId,
        maxSeq: 0,
        initialized: false
      };
      setDiffLayoutRequest(null);
    }
    if (data.loading) return;
    let highestSeq = uiCommandCursorRef.current.maxSeq;
    for (const record of data.records) {
      if (record.sequence > highestSeq) highestSeq = record.sequence;
    }
    if (!uiCommandCursorRef.current.initialized) {
      uiCommandCursorRef.current = {
        chatId: chat.chatId,
        maxSeq: highestSeq,
        initialized: true
      };
      return;
    }
    const prevMax = uiCommandCursorRef.current.maxSeq;
    for (const record of data.records) {
      if (record.sequence <= prevMax) continue;
      if (record.sequence > uiCommandCursorRef.current.maxSeq) {
        uiCommandCursorRef.current.maxSeq = record.sequence;
      }
      if (record.kind !== 'ui.command') continue;
      const action = record.data.action;
      if (action === 'open_file') {
        const relPath =
          typeof record.data.path === 'string' ? record.data.path.trim() : '';
        if (relPath !== '') {
          const rawStart = record.data.lineStart;
          const rawEnd = record.data.lineEnd;
          const lineStart =
            typeof rawStart === 'number' && Number.isInteger(rawStart) && rawStart >= 1
              ? rawStart
              : undefined;
          const lineEnd =
            lineStart !== undefined &&
            typeof rawEnd === 'number' &&
            Number.isInteger(rawEnd) &&
            rawEnd >= lineStart
              ? rawEnd
              : lineStart;
          setWorkspaceTab('tree');
          setWorkspaceFileTarget({
            relativePath: relPath,
            ...(lineStart === undefined ? {} : { lineStart, lineEnd })
          });
          setWorkspaceDrawerOpen(true);
        }
      } else if (action === 'open_diff') {
        const layout = record.data.layout;
        if (layout === 'unified' || layout === 'split') {
          setDiffLayoutRequest({ layout, seq: record.sequence });
        }
        const source =
          record.data.source === 'working-tree' || record.data.source === 'turn'
            ? record.data.source
            : undefined;
        const executionId =
          typeof record.data.executionId === 'string' ? record.data.executionId : undefined;
        const findRequestedTurn = (): TurnDiffReviewRequest | null => {
          if (executionId !== undefined) {
            for (let index = timeline.turns.length - 1; index >= 0; index -= 1) {
              const turn = timeline.turns[index];
              const assistant = turn?.assistant;
              if (
                assistant !== undefined &&
                assistant !== null &&
                assistant.executionId === executionId &&
                assistant.turnChangesSummary !== null
              ) {
                return {
                  chatId: data.chat.chatId,
                  executionId: assistant.executionId,
                  turnNumber: index + 1,
                  summary: assistant.turnChangesSummary,
                  workspaceDirectoryChanged:
                    data.chat.directory === undefined ||
                    hasLaterSuccessfulDirectoryChange(timeline.turns, index)
                };
              }
            }
          }
          return latestTurnDiffRequest;
        };

        if (source === 'working-tree') {
          setTurnDiffReview(null);
          openWorkspacePanelTab('diff');
        } else if (source === 'turn') {
          const requestedTurn = findRequestedTurn();
          if (requestedTurn !== null) {
            openTurnDiffInDrawer(requestedTurn);
          } else {
            openWorkspacePanelTab('diff');
          }
        } else if (gitDirtyCount > 0) {
          setTurnDiffReview(null);
          openWorkspacePanelTab('diff');
        } else {
          const requestedTurn = findRequestedTurn();
          if (requestedTurn !== null) {
            openTurnDiffInDrawer(requestedTurn);
          } else {
            setTurnDiffReview(null);
            openWorkspacePanelTab('diff');
          }
        }
      } else if (action === 'focus_chat') {
        composerTextareaRef.current?.focus();
      }
    }
  }, [
    chat.chatId,
    data.chat.chatId,
    data.chat.directory,
    data.loading,
    data.records,
    gitDirtyCount,
    latestTurnDiffRequest,
    openTurnDiffInDrawer,
    openWorkspacePanelTab,
    timeline.turns
  ]);

  const canRetryTurn =
    data.chat.status === 'active' &&
    !running &&
    pendingSubmission === null &&
    roleSwitchIntent === null &&
    contextRestartIntent === null &&
    !compacting &&
    !permissionBusy;

  const headerProjectLabel =
    data.chat.directory === undefined
      ? '日常对话'
      : effectiveWorkspaceSummary?.directoryName ?? directoryBaseName(data.chat.directory);

  const composerBlockedReason = imageInputBlockReason ?? (compacting
    ? '正在压缩上下文，压缩完成前暂不可发送新消息'
    : permissionBusy
      ? '正在更新权限模式，确认完成前暂不可发送新消息'
      : contextRestartBusy || contextRestartIntent
        ? contextRestartIntent?.phase === 'submitting'
          ? '正在重新开始上下文，普通消息和继续队列暂不可用；草稿、本机命令和只读核对仍可用'
          : '重新开始上下文待核对，普通消息和继续队列暂不可用；草稿、本机命令和只读核对仍可用'
        : roleSwitchIntent
          ? roleSwitchIntent.phase === 'submitting' && roleSwitchBusy
            ? '正在更换智能体，普通消息暂不能发送；草稿和本机命令仍可用'
            : '更换智能体待核对，普通消息和模型/思考设置暂不可用；草稿和本机命令仍可用'
          : pendingSubmission
            ? pendingSubmission.phase === 'submitting'
              ? '原提交仍在处理中，请等待结果'
              : '上次发送结果未确认，请先核对原提交'
            : null);

  const modelSettingsDisabledReason = archived
    ? '聊天已归档，不能调整模型/思考设置'
    : roleSwitchIntent !== null
      ? '更换智能体待核对，暂时不能调整模型/思考设置'
      : contextRestartIntent !== null
        ? '重新开始上下文待核对，暂时不能调整模型/思考设置'
        : modelEffortBusy
          ? '正在更新模型/思考设置…'
          : null;

  const latestSucceededPlanExecution = (() => {
    const lastTurn = timeline.turns.at(-1);
    const assistant = lastTurn?.assistant;
    return assistant !== undefined &&
      assistant !== null &&
      assistant.terminalOutcome === 'succeeded'
      ? assistant
      : null;
  })();
  const planApprovalTarget =
    !archived &&
    effectivePermissionMode === 'plan' &&
    !running &&
    !hasServerChatOccupancy &&
    !data.chat.queuePaused &&
    permissionDisabledReason === null &&
    composerBlockedReason === null &&
    latestSucceededPlanExecution !== null &&
    !dismissedPlanApprovals.has(latestSucceededPlanExecution.executionId)
      ? (['auto', 'accept-edits', 'full-access'] as const).find((mode) =>
          isPermissionModeSelectable(mode, permissionSupportedModes)
        ) ?? null
      : null;
  const planApprovalExecutionId = latestSucceededPlanExecution?.executionId ?? null;

  const dismissPlanApproval = () => {
    if (planApprovalExecutionId === null) return;
    setDismissedPlanApprovals((current) => {
      const next = new Set(current);
      next.add(planApprovalExecutionId);
      return next;
    });
  };

  const approvePlan = async () => {
    if (
      planApprovalTarget === null ||
      planApprovalExecutionId === null ||
      planApprovalBusy ||
      approvingPlanRef.current
    ) {
      return;
    }
    approvingPlanRef.current = true;
    const targetChatId = data.chat.chatId;
    setPlanApprovalBusy(true);
    setPlanApprovalError(null);
    try {
      const updated = await chatApi.updateSettings(targetChatId, {
        expectedRevision: data.chat.revision,
        permissionMode: planApprovalTarget
      });
      if (!mountedRef.current || activeChatIdRef.current !== targetChatId) return;
      data.applyAuthoritativeChat(updated);
      onChatChanged(updated);
      const latestDraft = loadChatDraft(targetChatId);
      const emptyDraft =
        latestDraft.text.trim() === '' &&
        latestDraft.projectRefs.length === 0 &&
        latestDraft.attachments.length === 0 &&
        (latestDraft.pastedBlocks?.length ?? 0) === 0 &&
        latestDraft.activeSkill === undefined;
      if (emptyDraft) {
        await send('请按上述方案开始实施。', []);
      } else if (latestDraft.text.trim() === '') {
        updateDraft('请按上述方案开始实施。');
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
      } else {
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
      }
    } catch (error) {
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        setPlanApprovalError(
          error instanceof ApiError
            ? reasonLabel(error.reasonCode) ?? error.message
            : `批准规划失败：${errorMessage(error)}`
        );
      }
    } finally {
      approvingPlanRef.current = false;
      if (mountedRef.current && activeChatIdRef.current === targetChatId) {
        setPlanApprovalBusy(false);
      }
    }
  };

  const fileDrop = useFileDropZone(!archived, addFiles);

  const workspaceBtnExpanded = workspaceDrawerOpen;

  const showControlledRightHandle =
    workspaceDrawerOpen &&
    !isOverlayViewport &&
    rightPanelWidth !== undefined &&
    onRightPanelWidthChange !== undefined;

  return (
    <>
      <div ref={workspaceRef} className="chat-workspace-session" style={{ display: 'contents' }}>
      <ChatHeaderBar
        chat={data.chat}
        role={role}
        headerRuntime={headerRuntime}
        projectLabel={headerProjectLabel}
        chats={chats}
        workspaceByChatId={workspaceByChatId}
        onOpenChat={onOpenChat}
        leftSidebarOpen={leftSidebarOpen}
        onToggleLeftSidebar={onToggleLeftSidebar}
        onOpenMobileSidebar={onOpenMobileSidebar}
        mobileMenuButtonRef={mobileMenuButtonRef}
        workspaceSummary={effectiveWorkspaceSummary}
        workspaceDrawerOpen={workspaceDrawerOpen}
        workspaceTab={workspaceTab}
        workspaceFilePreviewOpen={workspaceFileTarget !== null}
        latestTurnDiff={latestTurnDiffRequest}
        turnDiffReview={turnDiffReview}
        gitDirtyCount={gitDirtyCount}
        workspaceToggleRef={workspaceToggleRef}
        onToggleWorkspaceFiles={toggleWorkspaceFilesPanel}
        onOpenWorkspaceTab={openWorkspacePanelTab}
        onToggleTurnDiff={toggleTurnDiffPanel}
        directorySuggestions={directorySuggestions}
        directorySuggestionsState={directorySuggestionsState}
        dirSwitchBlockedReason={dirSwitchBlockedReason}
        onRequestDirectorySuggestions={requestDirectorySuggestions}
        onSelectDirectory={setChatDirectoryDirect}
        directoryBusy={directorySwitchBusy}
        rightRailVisible={!isOverlayViewport}
        onStartNewChat={onStartNewChat}
        menuOpen={menuOpen}
        menuRef={menuRef}
        menuTriggerRef={menuTriggerRef}
        onMenuOpenChange={setMenuOpen}
        onMenuKeyDown={onMenuKeyDown}
        onOpenRolePicker={(trigger) => void openRolePicker(undefined, false, trigger)}
        roleSwitchBlocked={roleSwitchIntent !== null || roleSwitchBusy}
        settingsOpen={settingsOpen}
        onOpenTrajectory={() => setTrajectoryOpen(true)}
        unknown={unknown}
        onReconcile={() => void reconcile()}
        onArchive={() => {
          void onArchive(data.chat).catch((error: unknown) => {
            setActionError(`归档失败：${errorMessage(error)}`);
          });
        }}
        onExportMarkdown={exportConversationMarkdown}
        onStartNewChatInDirectory={(directory, options) =>
          onStartNewChatInDirectory?.(directory, data.chat.roleId, options)
        }
        onUpdateChatMetadata={onUpdateChatMetadata}
        onSummarizeChatTitle={onSummarizeChatTitle}
        onChatChanged={onChatChanged}
        onError={setActionError}
      />

      <div className="chat-notices">
        {data.error ? (
          <div className="notice notice-error" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{data.error}</span>
            <button type="button" className="quiet-button" onClick={data.retry}>
              重试
            </button>
          </div>
        ) : null}
        {data.chat.queuePaused ? (
          <div className="notice notice-warn" role="status">
            <Pause size={15} aria-hidden="true" />
            <span>
              队列已暂停
              {timeline.pausedReason ? ` · ${reasonLabel(timeline.pausedReason)}` : ''}
              {contextRestartResumeBlockReason !== null
                ? ` · ${contextRestartResumeBlockMessage(contextRestartResumeBlockReason)}`
                : ''}
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void resume()}
              disabled={
                resuming ||
                archived ||
                contextRestartResumeBlockReason !== null
              }
              title={
                contextRestartResumeBlockReason === 'awaiting_new_message'
                  ? '请先发送一条新消息'
                  : contextRestartResumeBlockReason === 'directory_first'
                    ? '请先处理或撤回目录命令'
                    : contextRestartResumeBlockReason === 'pending_intent'
                      ? '重新开始上下文待核对'
                      : contextRestartResumeBlockReason === 'restart_required'
                        ? '需要先重新开始上下文'
                        : undefined
              }
            >
              {resuming ? '继续中…' : '继续队列'}
            </button>
            {role &&
            onOpenRoleSettings &&
            (!role.runnable ||
              (timeline.pausedReason !== null &&
                SETTINGS_RECOVERY_PAUSE_REASONS.has(timeline.pausedReason))) ? (
              <button
                type="button"
                className="quiet-button"
                onClick={() => onOpenRoleSettings(role.roleId)}
              >
                调整智能体设置
              </button>
            ) : null}
            {contextRestartCandidate.status === 'available' &&
            contextRestartIntent === null &&
            !contextRestartLocalWork ? (
              <button
                type="button"
                className="quiet-button"
                onClick={(event) => {
                  // Keep the trigger enabled and focused while the readback is
                  // pending, so it remains the dialog's return-focus owner.
                  event.currentTarget.focus();
                  void openContextRestart();
                }}
                aria-busy={contextRestartBusy || undefined}
              >
                {contextRestartBusy ? '读取中…' : '重新开始上下文…'}
              </button>
            ) : null}
          </div>
        ) : null}
        {contextRestartIntent ? (
          <div
            className="notice notice-warn notice--context-restart"
            role="status"
          >
            <RotateCcw size={15} aria-hidden="true" />
            <span>
              {contextRestartIntent.phase === 'submitting' && contextRestartBusy
                ? '正在重新开始上下文…'
                : contextRestartIntent.phase === 'awaiting_readback'
                  ? '重开回执已收到，等待聊天权威回读。'
                  : '重开结果未确认；原操作已保留，不会自动重试。'}
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void checkContextRestart()}
              disabled={contextRestartBusy}
            >
              {contextRestartBusy ? '核对中…' : '核对原重开'}
            </button>
            {contextRestartIntent.phase !== 'submitting' ? (
              <button
                type="button"
                className="quiet-button"
                onClick={() => void replayContextRestart()}
                disabled={contextRestartBusy}
              >
                显式重放原重开
              </button>
            ) : null}
          </div>
        ) : null}
        {contextRestartNotice ? (
          <p
            className="chat-action-note"
            role="status"
            tabIndex={-1}
            ref={contextRestartNoticeRef}
          >
            {contextRestartNotice}
          </p>
        ) : null}
        {contextRestartError ? (
          <p
            className="chat-action-note chat-action-note--error"
            role="alert"
            tabIndex={-1}
            ref={contextRestartErrorRef}
          >
            {contextRestartError}
          </p>
        ) : null}
        {unknown ? (
          <div className="notice notice-warn" role="status">
            <AlertCircle size={15} aria-hidden="true" />
            <span>上一轮结果未确认；只核对原输入与执行，不会自动重发。</span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void reconcile()}
              disabled={reconciling}
            >
              {reconciling ? '核对中…' : '核对原执行'}
            </button>
          </div>
        ) : null}
        {roleSwitchIntent ? (
          <div className="notice notice-warn role-switch-notice" role="status">
            <Users size={15} aria-hidden="true" />
            <span>
              {roleSwitchIntent.phase === 'submitting' && !roleSwitchBusy
                ? '更换结果未确认；原操作已保留。'
                : roleSwitchIntent.phase === 'submitting'
                  ? '正在更换智能体…'
                  : roleSwitchIntent.phase === 'awaiting_readback'
                    ? '更换回执已收到，等待聊天权威回读。'
                    : '更换结果未确认；原操作已保留。'}
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void checkRoleSwitch()}
              disabled={roleSwitchBusy}
            >
              {roleSwitchBusy ? '核对中…' : '核对原切换'}
            </button>
            {roleSwitchIntent.phase === 'unknown' ||
            roleSwitchIntent.phase === 'awaiting_readback' ||
            (roleSwitchIntent.phase === 'submitting' && !roleSwitchBusy) ? (
              <button
                type="button"
                className="quiet-button"
                onClick={() => void replayRoleSwitch()}
                disabled={roleSwitchBusy}
              >
                显式重放原切换
              </button>
            ) : null}
          </div>
        ) : null}
        {roleSwitchNotice ? (
          <p className="chat-action-note" role="status">
            {roleSwitchNotice}
          </p>
        ) : null}
        {roleSwitchError && !rolePickerOpen ? (
          <p className="chat-action-note chat-action-note--error" role="alert">
            {roleSwitchError}
            {roleSwitchRetryTargetId !== undefined ? (
              <button
                type="button"
                className="quiet-button"
                onClick={(event) =>
                  void openRolePicker(
                    roleSwitchRetryTargetId,
                    false,
                    event.currentTarget
                  )
                }
                disabled={roleSwitchBusy}
              >
                重新选择
              </button>
            ) : null}
          </p>
        ) : null}
        {priorityIntent ? (
          <div className="notice notice-warn notice--priority" role="status">
            <Zap size={15} aria-hidden="true" />
            <span>{priorityIntentMessage(priorityIntent.phase)}</span>
            {priorityIntent.phase === 'admitted' ||
            priorityIntent.phase === 'control_unknown' ? (
              <button
                type="button"
                className="quiet-button"
                onPointerDown={(event) => claimPriorityFocus(event.currentTarget)}
                onKeyDown={claimPriorityKeyboardFocus}
                onClick={() => void deliverPriorityControl(priorityIntent)}
                disabled={priorityBusy}
              >
                {priorityBusy
                  ? '处理中…'
                  : priorityIntent.phase === 'admitted'
                    ? '继续中断并发送'
                    : '继续原中断请求'}
              </button>
            ) : null}
            {priorityIntent.phase === 'submitting' ||
            priorityIntent.phase === 'submit_unknown' ? (
              <button
                type="button"
                className="quiet-button"
                onPointerDown={(event) => claimPriorityFocus(event.currentTarget)}
                onKeyDown={claimPriorityKeyboardFocus}
                onClick={() => void checkPending()}
                disabled={checkingPending}
              >
                {checkingPending ? '核对中…' : '核对原提交'}
              </button>
            ) : null}
          </div>
        ) : pendingSubmission ? (
          <div className="notice notice-warn" role="status">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              {pendingSubmission.phase === 'submitting'
                ? '原提交仍在处理中；请等待结果，不会生成新的 inputId。'
                : '上次发送结果未确认；已保留原 input 身份和文本。'}
            </span>
            {pendingSubmission.phase === 'unknown' ? (
              <button
                type="button"
                className="quiet-button"
                onClick={() => void checkPending()}
                disabled={checkingPending}
              >
                {checkingPending ? '核对中…' : '核对原提交'}
              </button>
            ) : null}
          </div>
        ) : null}
        {unresolvedLocalCommand ? (
          <div className="notice notice-warn notice--local-command" role="status">
            <Terminal size={15} aria-hidden="true" />
            <span>
              {unresolvedLocalCommand.phase === 'submitting'
                ? '本机命令仍在处理中；请等待结果，不会生成新的命令 ID。'
                : archived
                  ? '本机命令结果未确认；此聊天已归档，只能只读核对。'
                  : '本机命令结果未确认；已保留原命令 ID 和文本。'}
            </span>
            {unresolvedLocalCommand.phase === 'unknown' ? (
              <>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => void checkLocalCommand()}
                  disabled={checkingLocalCommand || localCommandBusy}
                >
                  {checkingLocalCommand ? '核对中…' : '核对原命令'}
                </button>
                {!archived &&
                localCommandCheck?.commandId === unresolvedLocalCommand.commandId &&
                localCommandCheck.status === 'not_found' ? (
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => void resubmitLocalCommand()}
                    disabled={
                      checkingLocalCommand ||
                      localCommandBusy ||
                      sending ||
                      pendingSubmission !== null
                    }
                  >
                    再次提交原命令
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        {shellCommandBusy ? (
          <p className="chat-action-note" role="status">
            正在运行本机命令…
          </p>
        ) : null}
        {localCommandNotice ? (
          <p className="chat-action-note" role="status">
            {localCommandNotice}
          </p>
        ) : null}
        {stopNotice ? (
          <p className="chat-action-note" role="status">
            {stopNotice}
          </p>
        ) : null}
        {priorityNoticeVisible ? (
          <p className="chat-action-note" role="status">
            {priorityNotice}
          </p>
        ) : null}
        {priorityError ? (
          <p className="chat-action-note chat-action-note--error" role="alert">
            {priorityError}
          </p>
        ) : null}
        {actionError ? (
          <p className="chat-action-note chat-action-note--error" role="alert">
            {actionError}
          </p>
        ) : null}
          </div>

          <div
            className="chat-workspace-main"
            inert={workspaceDrawerOpen && isOverlayViewport ? true : undefined}
            {...fileDrop.handlers}
          >
            {fileDrop.active ? <FileDropOverlay /> : null}
            <ChatMessages
            chat={data.chat}
            records={visibleRecords}
            turns={timeline.turns}
            role={role}
            roles={roles}
            configs={configs}
            runtimes={runtimes}
            activeRuntime={headerRuntime}
            onTriggerSlash={triggerSlashFromWelcome}
            onTriggerAtMention={triggerAtMentionFromWelcome}
            onOpenWorkspaceFiles={() => openWorkspacePanelTab('tree')}
            onOpenDiffInDrawer={openTurnDiffInDrawer}
            onApprove={approve}
            onCheckApproval={checkApproval}
            checkingApprovalKey={checkingApprovalKey}
            executionModels={executionModels}
            priorityCancellations={priorityCancellations}
            onEditAndResend={editAndResend}
            onRetryTurn={retryTurn}
            onForkTurn={forkTurn}
            onQuoteText={quoteSelectedText}
            onOpenChat={onOpenChat}
            onOpenTurnShare={(request) => setTurnShareIntent(request)}
            onOpenWorkspaceFile={openWorkspaceFile}
            workspaceFileIndex={workspaceFileIndex}
            canRetryTurn={canRetryTurn}
            unreadTurnIndex={unreadTurnIndex}
            composerTextareaRef={composerTextareaRef}
          />

          <ChatPendingQueueBar
            chatId={data.chat.chatId}
            inputs={pendingQueueInputs}
            pendingBusy={pendingBusy}
            interruptEligible={
              activeTurn &&
              !compacting &&
              !permissionBusy &&
              pendingSubmission === null &&
              priorityIntent === null &&
              !archived &&
              !selectedPriority &&
              contextRestartIntent === null &&
              !contextRestartBusy
            }
            priorityBusy={priorityBusy}
            onEdit={editPending}
            onWithdraw={withdrawPending}
            onWithdrawAndFill={withdrawPendingAndFill}
            onInterrupt={interruptPending}
          />

          {planApprovalTarget !== null ? (
            <PlanApprovalBanner
              targetMode={planApprovalTarget}
              busy={planApprovalBusy}
              error={planApprovalError}
              onApprove={approvePlan}
              onDismiss={dismissPlanApproval}
            />
          ) : null}

          <ChatTodoDock summary={todoDockSummary} />

          <ChatComposer
            chatId={data.chat.chatId}
            value={draft}
            onChange={updateDraft}
            projectRefs={draftRefs}
            onProjectRefsChange={updateProjectRefs}
            projectContext={data.chat.directory === undefined ? null : projectContext}
            mountedSkills={authoritativeMountedSkills}
            mountedSkillsReady={skillsVerificationReady}
            activeSkill={draftActiveSkill}
            onActiveSkillChange={updateActiveSkill}
            mentionCandidates={mentionCandidates}
            mentionLoading={mentionLoading}
            onRequestMentionCandidates={ensureMentionCandidates}
            modelSummaryLabel={modelSummaryLabel(data.chat, role, configs)}
            modelSummaryTitle={`${resolvedModelLabel(data.chat, role, configs)} · ${thinkingLabel(data.chat, role, configs)}`}
            rolePopover={{
              mode: 'chat',
              currentRole: role,
              roles,
              configs,
              runtimes,
              candidates: composerRoleEligibility.candidates,
              eligibilityReason: composerRoleEligibilityReason,
              busy: roleSwitchBusy,
              disabled: archived,
              error: roleSwitchError,
              onOpen: openComposerRolePopover,
              onSelectTarget: selectRoleSwitchTarget,
              onConfirmSwitch: confirmComposerRoleSwitch,
              onReturnFocus: () => composerTextareaRef.current?.focus()
            }}
            modelEffortPopover={{
              summaryLabel: modelSummaryLabel(data.chat, role, configs),
              summaryTitle: `${resolvedModelLabel(data.chat, role, configs)} · ${thinkingLabel(data.chat, role, configs)}`,
              nativeModels:
                headerRuntime === undefined
                  ? []
                  : runtimeStatuses[headerRuntime.runtimeId]?.models ?? [],
              currentModel: data.chat.settings.model,
              currentThinking: data.chat.settings.thinking,
              roleModel: role?.model ?? configs.find(
                (item) => item.runtimeConfigId === role?.runtimeConfigId
              )?.model,
              roleThinking: role?.thinking ?? configs.find(
                (item) => item.runtimeConfigId === role?.runtimeConfigId
              )?.thinking,
              busy: modelEffortBusy,
              disabledReason: modelSettingsDisabledReason,
              error: modelEffortError,
              onApply: applyModelEffort,
              onReturnFocus: () => composerTextareaRef.current?.focus()
            }}
            pastedBlocks={draftPastedBlocks}
            onPastedBlocksChange={updatePastedBlocks}
            quotedText={quotedText}
            onQuotedTextChange={updateQuotedText}
            draftStorageChatId={data.chat.chatId}
            sentHistory={sentHistory}
            globalInputEnabled={!archived}
            onOpenSettings={
              roleSwitchIntent === null && !roleSwitchBusy
                ? () => setSettingsOpen(true)
                : undefined
            }
            onStartNewChat={onStartNewChat}
            onOpenChat={onOpenChat}
            permissionMode={effectivePermissionMode}
            permissionModeIsOverride={permissionModeIsOverride}
            permissionSupportedModes={permissionSupportedModes}
            permissionBusy={permissionBusy}
            permissionDisabledReason={permissionDisabledReason}
            onChangePermissionMode={handlePermissionModeChange}
            contextUsage={activeContextUsage}
            manualCompactionSupported={manualCompactionSupported}
            manualCompactionDisabledReason={manualCompactionDisabledReason}
            compacting={compacting}
            compactionError={compactionError}
            onCompactContext={handleCompactContext}
            externalTextareaRef={composerTextareaRef}
            directorySuggestions={directorySuggestions}
            directorySuggestionsState={directorySuggestionsState}
            directorySuggestionContext={directorySuggestionContext}
            onRequestDirectorySuggestions={() => void requestDirectorySuggestions()}
            onCloseDirectorySuggestions={closeDirectorySuggestions}
            draftUnsaved={draftUnsaved}
            attachments={draftAttachments}
            onFiles={addFiles}
            onRemoveAttachment={removeAttachment}
            onCheckAttachment={checkAttachment}
            onRetryAttachment={retryAttachment}
            onSend={send}
            onSendOrdinary={sendOrdinary}
            onInterruptAndSend={interruptDraft}
            onStop={stop}
            sending={sending || localCommandBusy}
            interrupting={priorityBusy || (sending && priorityIntent !== null)}
            stopping={stopping}
            running={running}
            interruptEligible={
              activeTurn &&
              !compacting &&
              !permissionBusy &&
              pendingSubmission === null &&
              priorityIntent === null &&
              !archived &&
              !selectedPriority &&
              contextRestartIntent === null &&
              !contextRestartBusy
            }
            disabled={archived}
            error={sendError}
            blockedReason={composerBlockedReason}
            roleName={role?.name ?? '这个角色'}
            imageHint={imageCapabilityHint}
            allowLocalCommandsWhileBlocked={
              (roleSwitchIntent !== null || contextRestartIntent !== null) &&
              pendingSubmission === null &&
              !compacting &&
              !permissionBusy
            }
          />
          <WorkspaceTerminalDrawerSlot
            chatId={data.chat.chatId}
            chatDirectory={data.chat.directory}
            gitBranch={effectiveWorkspaceSummary?.git?.branch ?? undefined}
            onQuoteText={quoteSelectedText}
          />
          </div>
      </div>

      {rightDockHost
        ? createPortal(
            <>
              {showControlledRightHandle ? (
                <PaneResizeHandle
                  orientation="vertical"
                  invertDelta
                  value={rightPanelWidth}
                  min={RIGHT_PANEL_WIDTH_MIN}
                  max={rightPanelMaxWidth ?? RIGHT_PANEL_WIDTH_MAX}
                  defaultValue={RIGHT_PANEL_WIDTH_DEFAULT}
                  label="调整右侧工作区面板宽度"
                  onChange={onRightPanelWidthChange}
                  onReset={onRightPanelWidthReset}
                />
              ) : null}

              {!workspaceDrawerOpen && !isOverlayViewport ? (
                <ChatRightMiniRail
                  activeTab={workspaceTab}
                  changedFilesCount={effectiveWorkspaceSummary?.git?.dirtySummary.total ?? 0}
                  onExpand={() => openWorkspacePanelTab(workspaceTab)}
                  onOpenTab={(tab) => openWorkspacePanelTab(tab)}
                />
              ) : null}

              <ChatWorkspaceDrawer
                chatId={data.chat.chatId}
                chatDirectory={data.chat.directory}
                workspaceSummary={effectiveWorkspaceSummary}
                summaryState={workspaceSummaryState}
                summaryError={workspaceSummaryError}
                open={workspaceDrawerOpen}
                isOverlay={isOverlayViewport}
                activeTab={workspaceTab}
                onTabChange={(tab) => {
                  setWorkspaceFileTarget(null);
                  setWorkspaceTab(tab);
                }}
                onRefresh={handleRefreshWorkspace}
                refreshToken={workspaceRefreshToken}
                projectRefs={draftRefs}
                onInsertPath={insertPathFromDrawer}
                onAddProjectRef={addProjectRefFromDrawer}
                onTreeEntriesLoaded={handleTreeEntriesLoaded}
                onClose={closeWorkspaceDrawer}
                onSelectDirectory={setChatDirectoryDirect}
                recentDirectories={mergeRecentWorkspaces(readRecentWorkspaces(), chats ?? [])}
                dirSwitchBlockedReason={dirSwitchBlockedReason}
                currentWidth={rightPanelWidth}
                maxWidth={rightPanelMaxWidth ?? RIGHT_PANEL_WIDTH_MAX}
                onToggleWide={toggleWideRightPanel}
                onOpenFilePreview={(target) => setWorkspaceFileTarget(target)}
                turnDiffReview={turnDiffReview}
                latestTurnReview={latestTurnDiffRequest}
                onSelectTurnReview={(request) => setTurnDiffReview(request)}
                turnDiffReviewDirectoryChanged={liveTurnDiffDirectoryChanged}
                onClearTurnDiffReview={() => setTurnDiffReview(null)}
                diffLayoutRequest={diffLayoutRequest}
                filePreviewTarget={workspaceFileTarget}
                onCloseFilePreview={() => setWorkspaceFileTarget(null)}
                onAddProjectRefRange={addProjectRefRange}
              />
            </>,
            rightDockHost
          )
        : null}

      {trajectoryOpen && typeof document !== 'undefined'
        ? createPortal(
        <div
          className="trajectory-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target !== event.currentTarget) return;
            setTrajectoryOpen(false);
            window.requestAnimationFrame(() => menuTriggerRef.current?.focus());
          }}
        >
          <section
            className="trajectory-overlay__dialog"
            role="dialog"
            aria-modal="true"
            aria-label="原始执行轨迹"
          >
            <header className="trajectory-overlay__head">
              <strong>原始执行轨迹</strong>
              <button
                ref={trajectoryCloseRef}
                type="button"
                className="quiet-button"
                aria-label="关闭原始执行轨迹"
                onClick={() => {
                  setTrajectoryOpen(false);
                  window.requestAnimationFrame(() => menuTriggerRef.current?.focus());
                }}
              >
                关闭原始执行轨迹
              </button>
            </header>
            <div className="trajectory-overlay__body">
              <ChatTrajectoryView
                chatId={data.chat.chatId}
                roleName={role?.name ?? '助手'}
                directory={data.chat.directory}
                hasWorkspaceDirectory={data.chat.directory !== undefined}
                turns={timeline.turns}
                records={visibleRecords}
                executionModels={executionModels}
                runtimes={runtimes}
                isStreaming={running}
                onOpenDiffInDrawer={openTurnDiffInDrawer}
              />
            </div>
          </section>
        </div>,
            document.body
          )
        : null}

      {rolePickerOpen ? (
        <ChatRolePicker
          chat={data.chat}
          currentRole={role}
          roles={roles}
          configs={configs}
          runtimes={runtimes}
          inputs={data.inputs}
          busy={roleSwitchBusy}
          error={roleSwitchError}
          initialSelectedRoleId={roleSwitchInitialTargetId}
          onSelectionChange={selectRoleSwitchTarget}
          onClose={closeRolePicker}
          onConfirm={async (target) => {
            await confirmRoleSwitch(target);
          }}
          returnFocusRef={menuTriggerRef}
        />
      ) : null}

      {settingsOpen && roleSwitchIntent === null ? (
        <ChatSettingsDialog
          chat={data.chat}
          role={role}
          configs={configs}
          runtime={headerRuntime}
          nativeModels={
            headerRuntime === undefined
              ? []
              : runtimeStatuses[headerRuntime.runtimeId]?.models ?? []
          }
          onClose={() => setSettingsOpen(false)}
          onSaved={onChatChanged}
          returnFocusRef={menuTriggerRef}
        />
      ) : null}

      {turnShareIntent !== null ? (
        <ShareConversationModal
          chatId={data.chat.chatId}
          chatTitle={data.chat.title}
          chatDirectory={effectiveWorkspaceSummary?.git?.repoRoot ?? data.chat.directory}
          knownChats={chats}
          knownRoles={roles}
          initialMode={turnShareIntent.mode}
          initialSelectedTurnIndices={turnShareIntent.selectedTurnIndices}
          initialTargetKind="chat"
          onClose={() => setTurnShareIntent(null)}
          onOpenChat={onOpenChat}
        />
      ) : null}

      {contextRestartOpen && contextRestartPlan !== null ? (
        <Dialog
          title="重新开始上下文？"
          description="只解除这条聊天的旧上下文绑定；旧消息、附件和记录保留，不会自动发送消息或继续队列。"
          onClose={closeContextRestart}
          busy={contextRestartBusy}
          className="context-restart-dialog"
          footer={
            <>
              <button
                type="button"
                className="quiet-button"
                onClick={closeContextRestart}
                disabled={contextRestartBusy}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => void confirmContextRestart()}
                disabled={contextRestartBusy}
              >
                {contextRestartBusy ? '确认中…' : '确认重新开始'}
              </button>
            </>
          }
        >
          <dl className="context-restart-facts">
            <div>
              <dt>角色</dt>
              <dd>{role?.name ?? '当前角色'}</dd>
            </div>
            <div>
              <dt>目录</dt>
              <dd>
                <code>{contextRestartPlan.expectedDirectory}</code>
              </dd>
            </div>
            <div>
              <dt>原因</dt>
              <dd>最新消息因原会话不可恢复被拒绝</dd>
            </div>
            <div>
              <dt>聊天版本</dt>
              <dd>{contextRestartPlan.expectedRevision}</dd>
            </div>
          </dl>
          <p>
            确认时会重新读取 Chat、完整输入和记录；若原失败或身份发生变化，将取消并说明，不会发送请求。
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
