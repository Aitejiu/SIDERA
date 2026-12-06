import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Clock,
  FileDiff,
  FolderGit2,
  LoaderCircle,
  MessageSquare,
  Search,
  Sparkles,
  Terminal,
  User,
  Wrench,
  X
} from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { classifySingleTool } from './activitySummary.js';
import { ChatCopyButton } from './ChatCopyButton.js';
import { leafFileName, parseObservedToolFileChanges } from './diffUtils.js';
import { hasLaterSuccessfulDirectoryChange } from './directoryChange.js';
import { OpenInAppButton } from './OpenInAppButton.js';
import type { TurnDiffReviewRequest } from './TurnChangesCard.js';
import { UnifiedDiffView } from './UnifiedDiffView.js';
import type { ChatTurn } from './chatRecords.js';
import { collectRuntimeHandoffs, isSessionLostHandoffReason } from './chatRecords.js';
import { applyExecutionSnapshot, type TracePreview } from './trace.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import type {
  ChatRecord,
  ChatTurnChangesSummary,
  ChatTurnSnapshot,
  ExecutionSnapshot,
  RuntimeInstallation
} from './types.js';

export type TrajectoryCategory =
  | 'all'
  | 'user_input'
  | 'reasoning'
  | 'tool_call'
  | 'assistant_output'
  | 'file_change'
  | 'system_compaction';

export type TrajectoryEventKind = Exclude<TrajectoryCategory, 'all'>;

export type TrajectoryEventStatus =
  | 'completed'
  | 'failed'
  | 'in_progress'
  | 'interrupted'
  | 'unknown';

type TrajectoryFilter = 'all' | 'tools' | 'files' | 'thoughts';

type TrajectoryGroupKind = 'turn' | 'command' | 'system' | 'handoff';

type InspectorMode = 'overview' | 'patch' | 'json';

type TrajectoryTimeKind = 'verified_span' | 'recorded_at' | 'unknown';

interface TrajectoryEventItem {
  readonly id: string;
  readonly turnNumber: number;
  readonly inputId: string;
  readonly executionId: string | null;
  readonly category: TrajectoryEventKind;
  readonly categoryLabel: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly status: TrajectoryEventStatus;
  readonly statusLabel: string;
  readonly startIso: string | null;
  readonly endIso: string | null;
  readonly durationMs: number | null;
  readonly timeKind: TrajectoryTimeKind;
  readonly workspaceDirectoryChanged: boolean;
  readonly targetPath: string | null;
  readonly inputPreview: TracePreview | null;
  readonly outputPreview: TracePreview | null;
  readonly errorPreview: TracePreview | null;
  readonly textBody: string | null;
  readonly toolCallId: string | null;
  readonly toolIdentityNote: string | null;
  readonly fileSummary: ChatTurnChangesSummary | null;
  readonly filePathForDiff: string | null;
  readonly snapshot: ExecutionSnapshot | undefined;
  readonly usage: ReturnType<typeof applyExecutionSnapshot>['usage'];
  readonly searchText: string;
  readonly rawRecords: readonly ChatRecord[];
  readonly isLocalCommand: boolean;
}

interface TrajectoryTurnGroup {
  readonly turnNumber: number;
  readonly inputId: string;
  readonly executionId: string | null;
  readonly title: string;
  readonly status: TrajectoryEventStatus;
  readonly statusLabel: string;
  readonly startIso: string | null;
  readonly endIso: string | null;
  readonly durationMs: number | null;
  readonly timeKind: TrajectoryTimeKind;
  readonly modelLabel: string;
  readonly snapshot: ExecutionSnapshot | undefined;
  readonly events: readonly TrajectoryEventItem[];
  readonly groupKind: TrajectoryGroupKind;
}

interface ChatTrajectoryViewProps {
  readonly chatId: string;
  readonly roleName: string;
  readonly directory: string | undefined;
  readonly hasWorkspaceDirectory: boolean;
  readonly turns: readonly ChatTurn[];
  readonly records: readonly ChatRecord[];
  readonly executionModels: Readonly<Record<string, ExecutionSnapshot>>;
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly isStreaming?: boolean;
  readonly onOpenDiffInDrawer: (request: TurnDiffReviewRequest) => void;
}

const FILTER_OPTIONS: ReadonlyArray<{ readonly id: TrajectoryFilter; readonly label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'tools', label: '工具与命令' },
  { id: 'files', label: '文件改动' },
  { id: 'thoughts', label: '思考与回复' }
];

const INSPECTOR_TABS: ReadonlyArray<{ readonly id: InspectorMode; readonly label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'patch', label: '补丁对比' },
  { id: 'json', label: '原始 JSON' }
];

const NARROW_TRAJECTORY_QUERY = '(max-width: 959px)';

function useNarrowTrajectoryViewport(): boolean {
  const [isNarrow, setIsNarrow] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia(NARROW_TRAJECTORY_QUERY).matches;
    }
    return window.innerWidth > 0 && window.innerWidth < 960;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const query =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(NARROW_TRAJECTORY_QUERY)
        : null;
    const update = () => {
      setIsNarrow(
        query ? query.matches : window.innerWidth > 0 && window.innerWidth < 960
      );
    };
    update();
    if (query !== null) {
      query.addEventListener?.('change', update);
      return () => query.removeEventListener?.('change', update);
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return isNarrow;
}

function parseTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatClockTime(iso: string | null | undefined): string {
  const ms = parseTimeMs(iso);
  if (ms === null) return '时间未知';
  try {
    return new Date(ms).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
  } catch {
    return '时间未知';
  }
}

function eventTimeLabel(event: {
  readonly durationMs: number | null;
  readonly status: TrajectoryEventStatus;
  readonly startIso: string | null;
  readonly timeKind: TrajectoryTimeKind;
}): string {
  if (event.durationMs !== null) return formatVerifiedDuration(event.durationMs);
  if (event.startIso === null) return '时间未知';
  if (event.status === 'in_progress') {
    return `进行中 · 记录于 ${formatClockTime(event.startIso)}`;
  }
  if (event.timeKind === 'recorded_at') {
    return `记录于 ${formatClockTime(event.startIso)}`;
  }
  return formatClockTime(event.startIso);
}

function formatVerifiedDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) {
    return '未测得耗时';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(durationMs >= 10_000 ? 1 : 2)}s`;
  }
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function formatUsageNumber(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未提供';
  return value.toLocaleString('zh-CN');
}

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '未提供';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(value);
}

function mapToolStatus(
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'unknown'
): { readonly status: TrajectoryEventStatus; readonly label: string } {
  switch (status) {
    case 'completed':
      return { status: 'completed', label: '成功' };
    case 'failed':
      return { status: 'failed', label: '失败' };
    case 'in_progress':
      return { status: 'in_progress', label: '进行中' };
    case 'pending':
      return { status: 'in_progress', label: '等待中' };
    default:
      return { status: 'unknown', label: '未知' };
  }
}

function mapTurnOutcomeStatus(
  outcome: string | null,
  inputStatus: string
): { readonly status: TrajectoryEventStatus; readonly label: string } {
  if (outcome === 'succeeded' || outcome === 'completed') {
    return { status: 'completed', label: '已完成' };
  }
  if (outcome === 'failed') return { status: 'failed', label: '失败' };
  if (outcome === 'interrupted') return { status: 'interrupted', label: '已中断' };
  if (outcome === 'unknown') return { status: 'unknown', label: '未确认' };
  if (inputStatus === 'succeeded') return { status: 'completed', label: '已完成' };
  if (inputStatus === 'failed' || inputStatus === 'rejected') {
    return { status: 'failed', label: inputStatus === 'rejected' ? '已拒绝' : '失败' };
  }
  if (inputStatus === 'interrupted' || inputStatus === 'withdrawn') {
    return { status: 'interrupted', label: inputStatus === 'withdrawn' ? '已撤回' : '已中断' };
  }
  if (inputStatus === 'unknown') return { status: 'unknown', label: '未确认' };
  return { status: 'in_progress', label: '进行中' };
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function isoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

interface VerifiedSpan {
  readonly startIso: string;
  readonly endIso: string;
  readonly durationMs: number;
}

function verifiedSpanFrom(value: unknown): VerifiedSpan | null {
  const record = asRecord(value);
  if (record === null) return null;
  const startIso = isoTimestamp(record.startedAt);
  const endIso = isoTimestamp(record.finishedAt ?? record.completedAt);
  if (startIso === null || endIso === null) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return { startIso, endIso, durationMs: endMs - startMs };
}

function verifiedSpanForRecords(
  records: readonly ChatRecord[]
): VerifiedSpan | null {
  let startIso: string | null = null;
  let endIso: string | null = null;
  for (const record of records) {
    const span = verifiedSpanFrom(record.data);
    if (span !== null) return span;
    const data = asRecord(record.data);
    if (data === null) continue;
    startIso ??= isoTimestamp(data.startedAt);
    endIso ??= isoTimestamp(data.finishedAt ?? data.completedAt);
  }
  if (startIso === null || endIso === null) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return { startIso, endIso, durationMs: endMs - startMs };
}

function executionSpanForRecords(
  records: readonly ChatRecord[]
): VerifiedSpan | null {
  let startIso: string | null = null;
  let endIso: string | null = null;
  for (const record of records) {
    if (record.kind !== 'execution.started' && record.kind !== 'terminal') continue;
    const span = verifiedSpanFrom(record.data);
    if (span !== null) return span;
    const data = asRecord(record.data);
    if (data === null) continue;
    startIso ??= isoTimestamp(data.startedAt);
    endIso ??= isoTimestamp(data.finishedAt ?? data.completedAt);
  }
  if (startIso === null || endIso === null) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return { startIso, endIso, durationMs: endMs - startMs };
}

function recordTimeIso(record: ChatRecord | undefined): string | null {
  return record === undefined ? null : isoTimestamp(record.createdAt);
}

function timeKindFor(
  durationMs: number | null,
  startIso: string | null
): TrajectoryTimeKind {
  if (durationMs !== null) return 'verified_span';
  return startIso === null ? 'unknown' : 'recorded_at';
}

function terminalStateFromRecords(records: readonly ChatRecord[]): string | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (record.kind !== 'terminal') continue;
    const data = asRecord(record.data);
    return nonEmptyText(data?.outcome) ?? nonEmptyText(data?.state) ?? null;
  }
  return null;
}

const TERMINAL_SNAPSHOT_STATES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'interrupted',
  'unknown'
]);

function terminalStateFromSnapshot(
  snapshot: ExecutionSnapshot | undefined
): string | null {
  if (snapshot === undefined) return null;
  return TERMINAL_SNAPSHOT_STATES.has(snapshot.state) ? snapshot.state : null;
}

function formatModelLabel(
  model: ExecutionSnapshot['requestedModel'] | undefined
): string {
  return model === undefined ? '模型未核验' : `${model.providerId}/${model.modelId}`;
}

function looksLikeRelativeWorkspacePath(candidate: string | null): candidate is string {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\n')) return false;
  if (trimmed.includes('://')) return false;
  return trimmed.includes('/') || trimmed.includes('.');
}

function previewToSearchString(preview: TracePreview | null): string {
  if (!preview || preview.state !== 'available' || !preview.text) return '';
  return preview.text;
}

function statusPillIcon(status: TrajectoryEventStatus) {
  switch (status) {
    case 'failed':
      return <AlertCircle size={12} aria-hidden="true" />;
    case 'in_progress':
      return <LoaderCircle size={12} className="spin" aria-hidden="true" />;
    case 'interrupted':
    case 'unknown':
      return <Clock size={12} aria-hidden="true" />;
    default:
      return null;
  }
}

function categoryIcon(category: TrajectoryEventKind) {
  switch (category) {
    case 'user_input':
      return <User size={13} aria-hidden="true" />;
    case 'reasoning':
      return <Sparkles size={13} aria-hidden="true" />;
    case 'tool_call':
      return <Wrench size={13} aria-hidden="true" />;
    case 'assistant_output':
      return <Bot size={13} aria-hidden="true" />;
    case 'file_change':
      return <FileDiff size={13} aria-hidden="true" />;
    case 'system_compaction':
      return <Terminal size={13} aria-hidden="true" />;
  }
}

function previewStateLabel(state: TracePreview['state']): string {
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

export function ChatTrajectoryView({
  chatId,
  roleName,
  directory,
  hasWorkspaceDirectory,
  turns,
  records,
  executionModels,
  runtimes = [],
  onOpenDiffInDrawer
}: ChatTrajectoryViewProps) {
  const [categoryFilter, setCategoryFilter] = useState<TrajectoryFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showSystemEvents, setShowSystemEvents] = useState(false);
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>('overview');
  const [snapshotsByExecution, setSnapshotsByExecution] = useState<
    Readonly<Record<string, ChatTurnSnapshot>>
  >({});
  const [snapshotLoadingId, setSnapshotLoadingId] = useState<string | null>(null);
  const [snapshotErrors, setSnapshotErrors] = useState<Readonly<Record<string, string>>>({});
  const isNarrow = useNarrowTrajectoryViewport();
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const mobileBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const eventRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const restoreMobileDetailFocusRef = useRef(false);
  const activeChatRef = useRef(chatId);
  activeChatRef.current = chatId;

  useEffect(() => {
    setCollapsedTurns(new Set());
    setSelectedEventId(null);
    setSnapshotsByExecution({});
    setSnapshotLoadingId(null);
    setSnapshotErrors({});
    setSearchQuery('');
    setCategoryFilter('all');
    setShowSystemEvents(false);
    setInspectorMode('overview');
    setMobileDetailOpen(false);
  }, [chatId]);

  const { recordBySequence, recordsByExecution, compactionRecords } = useMemo(() => {
    const seqMap = new Map<number, ChatRecord>();
    const execMap = new Map<string, ChatRecord[]>();
    const compactions: ChatRecord[] = [];
    for (const record of records) {
      seqMap.set(record.sequence, record);
      if (record.executionId) {
        const list = execMap.get(record.executionId);
        if (list) {
          list.push(record);
        } else {
          execMap.set(record.executionId, [record]);
        }
      }
      if (record.kind === 'chat.compacted' || record.kind === 'chat.context_boundary') {
        compactions.push(record);
      }
    }
    return {
      recordBySequence: seqMap,
      recordsByExecution: execMap,
      compactionRecords: compactions
    };
  }, [records]);

  const turnGroups = useMemo<readonly TrajectoryTurnGroup[]>(() => {
    const groups: TrajectoryTurnGroup[] = [];
    const placedCompactionSeqs = new Set<number>();

    turns.forEach((turn, index) => {
      const turnNumber = index + 1;
      const assistant = turn.assistant;
      const snapshot = assistant ? executionModels[assistant.executionId] : undefined;
      const traceView = assistant ? applyExecutionSnapshot(assistant.trace, snapshot) : null;
      const execRecords = assistant ? (recordsByExecution.get(assistant.executionId) ?? []) : [];
      const terminalOutcome =
        terminalStateFromRecords(execRecords) ??
        terminalStateFromSnapshot(snapshot) ??
        traceView?.terminalOutcome ??
        assistant?.terminalOutcome ??
        null;
      const turnOutcome = mapTurnOutcomeStatus(terminalOutcome, turn.input.status);
      const events: TrajectoryEventItem[] = [];
      const workspaceDirectoryChanged =
        directory !== undefined && hasLaterSuccessfulDirectoryChange(turns, index);

      const turnSpan = executionSpanForRecords(execRecords);
      const firstExecutionRecord = execRecords[0];
      const turnStartIso =
        turnSpan?.startIso ??
        recordTimeIso(firstExecutionRecord) ??
        isoTimestamp(turn.input.createdAt);
      const turnEndIso = turnSpan?.endIso ?? null;
      const turnDurationMs = turnSpan?.durationMs ?? null;
      const turnTimeKind = timeKindFor(turnDurationMs, turnStartIso);
      const model =
        snapshot?.reportedModel ??
        snapshot?.requestedModel ??
        traceView?.reportedModel ??
        traceView?.requestedModel;
      const modelLabel = formatModelLabel(model);

      const trimmedInput = turn.input.text.trim();
      const inputRecords = records.filter((record) => {
        if (record.kind !== 'input.submitted') return false;
        const data = asRecord(record.data);
        return data?.inputId === turn.input.inputId;
      });
      const inputTimeIso =
        recordTimeIso(inputRecords[0]) ?? isoTimestamp(turn.input.createdAt);
      const isDirectoryCommand = turn.input.kind === 'directory_command';
      const inputStatusInfo = isDirectoryCommand
        ? mapTurnOutcomeStatus(null, turn.input.status)
        : { status: 'completed' as const, label: '已发送' };
      events.push({
        id: `${turn.input.inputId}:user_input`,
        turnNumber,
        inputId: turn.input.inputId,
        executionId: assistant?.executionId ?? null,
        category: isDirectoryCommand ? 'system_compaction' : 'user_input',
        categoryLabel: isDirectoryCommand ? '本机命令' : '用户输入',
        title: isDirectoryCommand
          ? `目录切换 ${trimmedInput || '(空命令)'}`
          : trimmedInput
            ? trimmedInput.split('\n')[0]!.slice(0, 72)
            : '(空输入)',
        subtitle:
          (turn.input.projectRefs?.length ?? 0) > 0 || (turn.input.attachments?.length ?? 0) > 0
            ? `@引用 ${turn.input.projectRefs?.length ?? 0} · 附件 ${turn.input.attachments?.length ?? 0}`
            : null,
        status: inputStatusInfo.status,
        statusLabel: inputStatusInfo.label,
        startIso: inputTimeIso,
        endIso: null,
        durationMs: null,
        timeKind: timeKindFor(null, inputTimeIso),
        workspaceDirectoryChanged,
        targetPath: null,
        inputPreview: null,
        outputPreview: null,
        errorPreview: null,
        textBody: turn.input.text,
        toolCallId: null,
        toolIdentityNote: null,
        fileSummary: null,
        filePathForDiff: null,
        snapshot,
        usage: null,
        searchText: `${turn.input.inputId} ${turn.input.kind} ${turn.input.text}`.toLowerCase(),
        rawRecords: inputRecords,
        isLocalCommand: isDirectoryCommand
      });

      if (assistant && traceView) {
        // Reasoning event
        if (assistant.reasoning.trim().length > 0) {
          const reasoningRecords = execRecords.filter((r) => r.kind === 'reasoning.delta');
          const reasoningSpan = verifiedSpanForRecords(reasoningRecords);
          const reasoningStartIso =
            reasoningSpan?.startIso ?? recordTimeIso(reasoningRecords[0]);
          const reasoningDurationMs = reasoningSpan?.durationMs ?? null;
          events.push({
            id: `${turn.input.inputId}:reasoning`,
            turnNumber,
            inputId: turn.input.inputId,
            executionId: assistant.executionId,
            category: 'reasoning',
            categoryLabel: '思考过程',
            title: `${roleName} 思考链 (${assistant.reasoning.length} 字符)`,
            subtitle: assistant.reasoning.trim().split('\n')[0]?.slice(0, 68) ?? null,
            status: turnOutcome.status === 'in_progress' ? 'in_progress' : 'completed',
            statusLabel: turnOutcome.status === 'in_progress' ? '进行中' : '已记录',
            startIso: reasoningStartIso,
            endIso: reasoningSpan?.endIso ?? null,
            durationMs: reasoningDurationMs,
            timeKind: timeKindFor(reasoningDurationMs, reasoningStartIso),
            workspaceDirectoryChanged,
            targetPath: null,
            inputPreview: null,
            outputPreview: null,
            errorPreview: null,
            textBody: assistant.reasoning,
            toolCallId: null,
            toolIdentityNote: null,
            fileSummary: null,
            filePathForDiff: null,
            snapshot,
            usage: traceView.usage,
            searchText: `reasoning thinking ${assistant.reasoning}`.toLowerCase(),
            rawRecords: reasoningRecords,
            isLocalCommand: false
          });
        }

        // Trace items (tools & system events)
        for (const item of traceView.items) {
          if (item.kind === 'tool') {
            const tool = item.tool;
            const classified = classifySingleTool(tool);
            const toolStatus = mapToolStatus(tool.status);
            const toolRecords = tool.fragments
              .map((fragment) => recordBySequence.get(fragment.sequence))
              .filter((record): record is ChatRecord => record !== undefined);
            const toolSpan = verifiedSpanForRecords(toolRecords);
            const toolStartIso = toolSpan?.startIso ?? recordTimeIso(toolRecords[0]);
            const toolEndIso = toolSpan?.endIso ?? null;
            const toolDurationMs = toolSpan?.durationMs ?? null;
            const observedByFile = new Map<string, ChatTurnChangesSummary['files'][number]>();
            for (const record of toolRecords) {
              if (record.kind !== 'tool.result') continue;
              for (const parsed of parseObservedToolFileChanges(
                asRecord(record.data)?.fileChanges
              )) {
                observedByFile.set(parsed.file, parsed);
              }
            }
            const observedFiles = [...observedByFile.values()];
            const toolFileSummary: ChatTurnChangesSummary | null =
              observedFiles.length === 0
                ? null
                : {
                    source: 'observed_tools',
                    fileCount: observedFiles.length,
                    additions: observedFiles.reduce((sum, file) => sum + file.additions, 0),
                    deletions: observedFiles.reduce((sum, file) => sum + file.deletions, 0),
                    more: false,
                    truncated: false,
                    files: observedFiles
                  };

            const identityNotes: string[] = [];
            if (tool.identity === 'missing') identityNotes.push('无真实 toolCallId，未跨片段合并');
            if (tool.identity === 'ambiguous') identityNotes.push('同 ID 存在多归属');
            if (tool.startMissing) identityNotes.push('开始记录缺失，不补造耗时');
            if (tool.resultMissing) identityNotes.push('结果记录缺失');

            const validTarget = looksLikeRelativeWorkspacePath(classified.detailTarget)
              ? classified.detailTarget.trim()
              : null;

            events.push({
              id: `${turn.input.inputId}:tool:${tool.key}`,
              turnNumber,
              inputId: turn.input.inputId,
              executionId: assistant.executionId,
              category: 'tool_call',
              categoryLabel: `工具 · ${classified.categoryLabel}`,
              title: classified.headline,
              subtitle: observedFiles.length
                ? `${classified.detailTarget ?? tool.name} · 观测文件 ${observedFiles.length} 项`
                : (classified.detailTarget ?? tool.name),
              status: toolStatus.status,
              statusLabel: toolStatus.label,
              startIso: toolStartIso,
              endIso: toolEndIso,
              durationMs: toolDurationMs,
              timeKind: timeKindFor(toolDurationMs, toolStartIso),
              workspaceDirectoryChanged,
              targetPath: validTarget,
              inputPreview: tool.input,
              outputPreview: tool.output,
              errorPreview: tool.error,
              textBody: null,
              toolCallId: tool.toolCallId,
              toolIdentityNote: identityNotes.length > 0 ? identityNotes.join('；') : null,
              fileSummary: toolFileSummary,
              filePathForDiff: validTarget,
              snapshot,
              usage: traceView.usage,
              searchText: [
                tool.name,
                tool.status,
                tool.toolCallId ?? '',
                classified.headline,
                classified.detailTarget ?? '',
                ...observedFiles.map((file) => file.file),
                previewToSearchString(tool.input),
                previewToSearchString(tool.output),
                previewToSearchString(tool.error)
              ]
                .join(' ')
                .toLowerCase(),
              rawRecords: toolRecords,
              isLocalCommand: false
            });
          } else {
            const event = item.event;
            if (event.kind === 'reasoning' || event.kind === 'reply') continue;
            const rawRecord = recordBySequence.get(event.order);
            const rawData = asRecord(rawRecord?.data);
            const rawState =
              nonEmptyText(rawData?.outcome) ??
              nonEmptyText(rawData?.state) ??
              terminalOutcome;
            const systemStatus =
              event.kind === 'terminal'
                ? mapTurnOutcomeStatus(rawState, '')
                : { status: 'completed' as const, label: '已记录' };
            const systemStartIso = recordTimeIso(rawRecord);
            events.push({
              id: `${turn.input.inputId}:event:${event.key}`,
              turnNumber,
              inputId: turn.input.inputId,
              executionId: assistant.executionId,
              category: 'system_compaction',
              categoryLabel: '系统事件',
              title: event.label,
              subtitle: event.recordCount > 1 ? `${event.recordCount} 条记录` : null,
              status: systemStatus.status,
              statusLabel: systemStatus.label,
              startIso: systemStartIso,
              endIso: null,
              durationMs: null,
              timeKind: timeKindFor(null, systemStartIso),
              workspaceDirectoryChanged,
              targetPath: null,
              inputPreview: null,
              outputPreview: event.preview,
              errorPreview: null,
              textBody: event.preview?.state === 'available' ? event.preview.text : null,
              toolCallId: null,
              toolIdentityNote: null,
              fileSummary: null,
              filePathForDiff: null,
              snapshot,
              usage: traceView.usage,
              searchText: `${event.label} ${event.kind} ${rawState ?? ''} ${previewToSearchString(event.preview)}`.toLowerCase(),
              rawRecords: rawRecord === undefined ? [] : [rawRecord],
              isLocalCommand: false
            });
          }
        }

        // File change summary event
        if (assistant.turnChangesSummary && assistant.turnChangesSummary.fileCount > 0) {
          const summary = assistant.turnChangesSummary;
          const fileNames = summary.files.map((file) => leafFileName(file.file)).join('、');
          const summaryRecord = execRecords.find((r) => r.kind === 'terminal');
          const summaryStartIso = recordTimeIso(summaryRecord);
          events.push({
            id: `${turn.input.inputId}:file_change`,
            turnNumber,
            inputId: turn.input.inputId,
            executionId: assistant.executionId,
            category: 'file_change',
            categoryLabel: '文件变更',
            title:
              summary.source === 'observed_tools'
                ? `已观测文件操作 ${summary.fileCount} 项`
                : `本轮改动 ${summary.fileCount} 个文件 (+${summary.additions} / -${summary.deletions})`,
            subtitle: fileNames,
            status: 'completed',
            statusLabel:
              summary.source === 'observed_tools'
                ? '观测记录'
                : `+${summary.additions} -${summary.deletions}`,
            startIso: summaryStartIso,
            endIso: null,
            durationMs: null,
            timeKind: timeKindFor(null, summaryStartIso),
            workspaceDirectoryChanged,
            targetPath: summary.files[0]?.file ?? null,
            inputPreview: null,
            outputPreview: null,
            errorPreview: null,
            textBody: null,
            toolCallId: null,
            toolIdentityNote: null,
            fileSummary: summary,
            filePathForDiff: summary.files[0]?.file ?? null,
            snapshot,
            usage: traceView.usage,
            searchText: `file diff changes ${summary.files
              .map((f) => `${f.file} ${f.status}`)
              .join(' ')}`.toLowerCase(),
            rawRecords: summaryRecord === undefined ? [] : [summaryRecord],
            isLocalCommand: false
          });
        }

        // Assistant output event
        const assistantRecords = execRecords.filter(
          (record) =>
            record.kind === 'reply.delta' ||
            (record.kind === 'status' &&
              typeof asRecord(record.data)?.finalText === 'string' &&
              asRecord(record.data)!.finalText !== '')
        );
        const hasReplyDelta = assistantRecords.some(
          (record) => record.kind === 'reply.delta'
        );
        if (assistant.text.trim().length > 0 || hasReplyDelta) {
          const assistantSpan = verifiedSpanForRecords(assistantRecords);
          const assistantStartIso =
            assistantSpan?.startIso ??
            recordTimeIso(assistantRecords[assistantRecords.length - 1]) ??
            null;
          const assistantDurationMs = assistantSpan?.durationMs ?? null;
          events.push({
            id: `${turn.input.inputId}:assistant_output`,
            turnNumber,
            inputId: turn.input.inputId,
            executionId: assistant.executionId,
            category: 'assistant_output',
            categoryLabel: '助手输出',
            title:
              assistant.text.trim().length > 0
                ? assistant.text.trim().split('\n')[0]!.slice(0, 72)
                : `执行结束（${turnOutcome.label}）`,
            subtitle: `${assistant.text.length} 字符`,
            status: turnOutcome.status,
            statusLabel: turnOutcome.label,
            startIso: assistantStartIso,
            endIso: assistantSpan?.endIso ?? null,
            durationMs: assistantDurationMs,
            timeKind: timeKindFor(assistantDurationMs, assistantStartIso),
            workspaceDirectoryChanged,
            targetPath: null,
            inputPreview: null,
            outputPreview: null,
            errorPreview: null,
            textBody: assistant.text || null,
            toolCallId: null,
            toolIdentityNote: null,
            fileSummary: null,
            filePathForDiff: null,
            snapshot,
            usage: traceView.usage,
            searchText: `assistant reply ${assistant.text}`.toLowerCase(),
            rawRecords: assistantRecords,
            isLocalCommand: false
          });
        }
      }

      // Attach any compaction/boundary records scoped to this turn's time window
      const turnStartMs = parseTimeMs(turnStartIso);
      for (const comp of compactionRecords) {
        if (placedCompactionSeqs.has(comp.sequence)) continue;
        const compMs = parseTimeMs(comp.createdAt);
        const inTurnWindow =
          turnStartMs !== null &&
          compMs !== null &&
          compMs >= turnStartMs &&
          (index === turns.length - 1 ||
            (turns[index + 1] && compMs < (parseTimeMs(turns[index + 1]!.input.createdAt) ?? Infinity)));
        if (inTurnWindow) {
          placedCompactionSeqs.add(comp.sequence);
          const isCompacted = comp.kind === 'chat.compacted';
          events.push({
            id: `record:${comp.sequence}:${comp.kind}`,
            turnNumber,
            inputId: turn.input.inputId,
            executionId: comp.executionId ?? null,
            category: 'system_compaction',
            categoryLabel: isCompacted ? '上下文压缩' : '上下文边界',
            title: isCompacted ? '上下文压缩完成' : '创建新原生会话上下文',
            subtitle: `#${comp.sequence}`,
            status: 'completed',
            statusLabel: '已记录',
            startIso: comp.createdAt,
            endIso: null,
            durationMs: null,
            timeKind: timeKindFor(null, comp.createdAt),
            workspaceDirectoryChanged,
            targetPath: null,
            inputPreview: null,
            outputPreview: null,
            errorPreview: null,
            textBody: null,
            toolCallId: null,
            toolIdentityNote: null,
            fileSummary: null,
            filePathForDiff: null,
            snapshot,
            usage: null,
            searchText: `${comp.kind} compaction boundary ${JSON.stringify(comp.data)}`.toLowerCase(),
            rawRecords: [comp],
            isLocalCommand: false
          });
        }
      }

      groups.push({
        turnNumber,
        inputId: turn.input.inputId,
        executionId: assistant?.executionId ?? null,
        title: trimmedInput ? trimmedInput.split('\n')[0]!.slice(0, 56) : `第 ${turnNumber} 轮`,
        status: turnOutcome.status,
        statusLabel: turnOutcome.label,
        startIso: turnStartIso,
        endIso: turnEndIso,
        durationMs: turnDurationMs,
        timeKind: turnTimeKind,
        modelLabel,
        snapshot,
        events,
        groupKind: isDirectoryCommand ? 'command' : 'turn'
      });
    });

    // Any remaining standalone compaction records before turn 1 or unmatched
    const unplaced = compactionRecords.filter((c) => !placedCompactionSeqs.has(c.sequence));
    if (unplaced.length > 0) {
      groups.push({
        turnNumber: groups.length + 1,
        inputId: 'standalone-compaction',
        executionId: null,
        title: '会话级系统与压缩事件',
        status: 'completed',
        statusLabel: '系统事件',
        startIso: unplaced[0]?.createdAt ?? null,
        endIso: null,
        durationMs: null,
        timeKind: 'recorded_at',
        modelLabel: '模型未核验',
        snapshot: undefined,
        events: unplaced.map((comp) => ({
          id: `record:${comp.sequence}:${comp.kind}`,
          turnNumber: groups.length + 1,
          inputId: 'standalone-compaction',
          executionId: comp.executionId ?? null,
          category: 'system_compaction',
          categoryLabel: comp.kind === 'chat.compacted' ? '上下文压缩' : '上下文边界',
          title:
            comp.kind === 'chat.compacted' ? '上下文压缩完成' : '上下文边界记录',
          subtitle: `#${comp.sequence}`,
          status: 'completed',
          statusLabel: '已记录',
          startIso: comp.createdAt,
          endIso: null,
          durationMs: null,
          timeKind: timeKindFor(null, comp.createdAt),
          workspaceDirectoryChanged: false,
          targetPath: null,
          inputPreview: null,
          outputPreview: null,
          errorPreview: null,
          textBody: null,
          toolCallId: null,
          toolIdentityNote: null,
          fileSummary: null,
          filePathForDiff: null,
          snapshot: undefined,
          usage: null,
          searchText: `${comp.kind} ${JSON.stringify(comp.data)}`.toLowerCase(),
          rawRecords: [comp],
          isLocalCommand: false
        })),
        groupKind: 'system'
      });
    }

    const controlRecords = records.filter(
      (record) => record.kind === 'local_command' || record.kind === 'chat.role_switched'
    );
    if (controlRecords.length > 0) {
      const groupNumber = groups.length + 1;
      groups.push({
        turnNumber: groupNumber,
        inputId: 'standalone-system-records',
        executionId: null,
        title: '会话级命令与控制事件',
        status: 'completed',
        statusLabel: '系统事件',
        startIso: recordTimeIso(controlRecords[0]),
        endIso: null,
        durationMs: null,
        timeKind: 'recorded_at',
        modelLabel: '模型未核验',
        snapshot: undefined,
        events: controlRecords.map((record) => {
          const data = asRecord(record.data);
          const isLocalCommand = record.kind === 'local_command';
          const command = typeof data?.command === 'string' ? data.command : 'unknown';
          const fromRoleId = typeof data?.fromRoleId === 'string' ? data.fromRoleId : null;
          const toRoleId = typeof data?.toRoleId === 'string' ? data.toRoleId : null;
          const title = isLocalCommand
            ? `本机命令 /${command}`
            : `切换智能体${fromRoleId !== null && toRoleId !== null ? ` ${fromRoleId} → ${toRoleId}` : ''}`;
          const startIso = recordTimeIso(record);
          return {
            id: `record:${record.sequence}:${record.kind}`,
            turnNumber: groupNumber,
            inputId: 'standalone-system-records',
            executionId: null,
            category: 'system_compaction',
            categoryLabel: isLocalCommand ? '本机命令' : '角色切换',
            title,
            subtitle: `#${record.sequence}`,
            status: 'completed',
            statusLabel: '已记录',
            startIso,
            endIso: null,
            durationMs: null,
            timeKind: timeKindFor(null, startIso),
            workspaceDirectoryChanged: false,
            targetPath: null,
            inputPreview: null,
            outputPreview: null,
            errorPreview: null,
            textBody: null,
            toolCallId: null,
            toolIdentityNote: null,
            fileSummary: null,
            filePathForDiff: null,
            snapshot: undefined,
            usage: null,
            searchText: `${record.kind} ${title} ${JSON.stringify(record.data)}`.toLowerCase(),
            rawRecords: [record],
            isLocalCommand: true
          };
        }),
        groupKind: 'command'
      });
    }

    const handoffGroups = collectRuntimeHandoffs(records, chatId).map((handoff) => {
      const targetRuntime =
        handoff.toRuntimeId === undefined
          ? undefined
          : runtimes.find((runtime) => runtime.runtimeId === handoff.toRuntimeId);
      const targetLabel =
        targetRuntime === undefined
          ? '新的运行环境'
          : runtimeDisplayName(targetRuntime.kind, targetRuntime.brand);
      const title = isSessionLostHandoffReason(handoff.reason)
        ? '原 CLI 会话缓存已过期，已从工作台历史自动恢复上下文'
        : `已切换至 ${targetLabel} · 已自动衔接前序对话`;
      return {
        handoff,
        group: {
          turnNumber: groups.length + 1,
          inputId: `handoff:${handoff.sequence}`,
          executionId: null,
          title,
          status: 'completed' as const,
          statusLabel: '已衔接',
          startIso: handoff.createdAt,
          endIso: null,
          durationMs: null,
          timeKind: 'recorded_at' as const,
          modelLabel: '',
          snapshot: undefined,
          events: [] as TrajectoryEventItem[],
          groupKind: 'handoff' as const
        }
      };
    });

    groups.sort((left, right) => {
      const leftMs = parseTimeMs(left.startIso);
      const rightMs = parseTimeMs(right.startIso);
      if (leftMs === null && rightMs === null) return 0;
      if (leftMs === null) return 1;
      if (rightMs === null) return -1;
      return leftMs - rightMs;
    });

    for (const { group, handoff } of handoffGroups) {
      let index = -1;
      if (handoff.inputId !== undefined) {
        index = groups.findIndex((candidate) => candidate.inputId === handoff.inputId);
      }
      if (index < 0 && handoff.coveredThroughInputId !== undefined) {
        const coveredIndex = groups.findIndex(
          (candidate) => candidate.inputId === handoff.coveredThroughInputId
        );
        if (coveredIndex >= 0) index = coveredIndex + 1;
      }
      if (index < 0) {
        const handoffMs = parseTimeMs(group.startIso);
        index = groups.findIndex((candidate) => {
          const candidateMs = parseTimeMs(candidate.startIso);
          return handoffMs !== null && candidateMs !== null && candidateMs > handoffMs;
        });
      }
      groups.splice(index < 0 ? groups.length : index, 0, group);
    }

    return groups;
  }, [
    turns,
    executionModels,
    recordsByExecution,
    recordBySequence,
    compactionRecords,
    roleName,
    directory,
    records,
    chatId,
    runtimes
  ]);

  const allEvents = useMemo(
    () => turnGroups.flatMap((group) => group.events),
    [turnGroups]
  );

  const filteredTurnGroups = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const matchesFilter = (event: TrajectoryEventItem): boolean => {
      if (
        event.category === 'system_compaction' &&
        !event.isLocalCommand &&
        !showSystemEvents
      ) {
        return false;
      }
      switch (categoryFilter) {
        case 'all':
          return true;
        case 'tools':
          return event.category === 'tool_call' || event.isLocalCommand;
        case 'files':
          return event.category === 'file_change';
        case 'thoughts':
          return event.category === 'reasoning' || event.category === 'assistant_output';
        default:
          return true;
      }
    };
    return turnGroups
      .map((group) => ({
        ...group,
        events: group.events.filter((event) => {
          if (!matchesFilter(event)) return false;
          if (normalizedQuery && !event.searchText.includes(normalizedQuery)) {
            return false;
          }
          return true;
        })
      }))
      .filter((group) =>
        group.groupKind === 'handoff'
          ? categoryFilter === 'all' &&
            (normalizedQuery === '' || group.title.toLowerCase().includes(normalizedQuery))
          : group.events.length > 0
      );
  }, [turnGroups, categoryFilter, searchQuery, showSystemEvents]);

  const visibleEvents = useMemo(
    () => filteredTurnGroups.flatMap((group) => group.events),
    [filteredTurnGroups]
  );

  const selectedEvent = useMemo(() => {
    if (visibleEvents.length === 0) return null;
    return visibleEvents.find((event) => event.id === selectedEventId) ?? visibleEvents[0]!;
  }, [visibleEvents, selectedEventId]);

  // Metrics & Token aggregation (strictly honest: never fabricate missing values)
  const metrics = useMemo(() => {
    let toolTotal = 0;
    let inputTokensTotal = 0;
    let outputTokensTotal = 0;
    let hasKnownUsage = false;

    for (const event of allEvents) {
      if (event.category === 'tool_call') {
        toolTotal += 1;
      }
    }

    // Aggregate files per turn. An authoritative summary (or a loaded ready
    // snapshot) owns that turn's file set; observed tool paths are only used
    // when the turn has no authoritative source. This prevents the same path
    // from being counted both as a known sample and as an authoritative extra.
    const knownFiles = new Set<string>();
    const turnFileStats: {
      readonly authoritativeCount: number | null;
      readonly hasUnlisted: boolean;
      readonly additions: number;
      readonly deletions: number;
    }[] = [];
    for (const group of turnGroups) {
      const loadedSnapshot = group.executionId
        ? snapshotsByExecution[group.executionId]
        : undefined;
      const authoritativeSummary =
        group.events.find(
          (event) => event.fileSummary?.source === 'authoritative'
        )?.fileSummary ?? null;
      const authoritativeSnapshot =
        loadedSnapshot !== undefined && loadedSnapshot.status === 'ready'
          ? loadedSnapshot
          : null;
      const turnKnown = new Set<string>();
      let authoritativeCount: number | null = null;
      let hasUnlisted = false;
      let additions = 0;
      let deletions = 0;
      if (authoritativeSummary !== null) {
        for (const file of authoritativeSummary.files) turnKnown.add(file.file);
        authoritativeCount = authoritativeSummary.fileCount;
        hasUnlisted =
          authoritativeSummary.fileCount > authoritativeSummary.files.length;
        additions = authoritativeSummary.additions;
        deletions = authoritativeSummary.deletions;
      } else if (authoritativeSnapshot !== null) {
        for (const file of authoritativeSnapshot.files) {
          turnKnown.add(file.file);
          additions += file.additions;
          deletions += file.deletions;
        }
        authoritativeCount = authoritativeSnapshot.files.length;
        hasUnlisted = authoritativeSnapshot.more || authoritativeSnapshot.truncated;
      } else {
        for (const event of group.events) {
          if (event.fileSummary?.source !== 'observed_tools') continue;
          for (const file of event.fileSummary.files) {
            turnKnown.add(file.file);
            additions += file.additions;
            deletions += file.deletions;
          }
        }
      }
      const hasChanges =
        turnKnown.size > 0 ||
        (authoritativeCount !== null && authoritativeCount > 0);
      if (!hasChanges) continue;
      for (const file of turnKnown) knownFiles.add(file);
      turnFileStats.push({ authoritativeCount, hasUnlisted, additions, deletions });
    }

    const authoritativeCounts = turnFileStats
      .map((stat) => stat.authoritativeCount)
      .filter((count): count is number => count !== null);
    let changedFilesCount = 0;
    let changedFilesApproximate = false;
    if (turnFileStats.length === 1) {
      changedFilesCount = turnFileStats[0]!.authoritativeCount ?? knownFiles.size;
    } else if (turnFileStats.length > 1) {
      if (turnFileStats.some((stat) => stat.hasUnlisted)) {
        changedFilesCount = Math.max(knownFiles.size, ...authoritativeCounts);
        changedFilesApproximate = true;
      } else {
        changedFilesCount = knownFiles.size;
      }
    }

    const seenUsageExecutionIds = new Set<string>();
    for (const turn of turns) {
      if (!turn.assistant || seenUsageExecutionIds.has(turn.assistant.executionId)) continue;
      seenUsageExecutionIds.add(turn.assistant.executionId);
      const tv = applyExecutionSnapshot(
        turn.assistant.trace,
        executionModels[turn.assistant.executionId]
      );
      if (tv.usage?.tokens) {
        if (typeof tv.usage.tokens.input === 'number') {
          inputTokensTotal += tv.usage.tokens.input;
          hasKnownUsage = true;
        }
        if (typeof tv.usage.tokens.output === 'number') {
          outputTokensTotal += tv.usage.tokens.output;
          hasKnownUsage = true;
        }
      }
    }

    const totalAdditions = turnFileStats.reduce((sum, stat) => sum + stat.additions, 0);
    const totalDeletions = turnFileStats.reduce((sum, stat) => sum + stat.deletions, 0);
    const failureCount = allEvents.filter((event) => event.status === 'failed').length;

    return {
      turnCount: turnGroups.filter((group) => group.groupKind === 'turn').length,
      toolTotal,
      changedFilesCount,
      changedFilesApproximate,
      totalAdditions,
      totalDeletions,
      failureCount,
      hasKnownUsage,
      inputTokensTotal,
      outputTokensTotal
    };
  }, [
    allEvents,
    turnGroups,
    turns,
    executionModels,
    snapshotsByExecution,
    compactionRecords
  ]);

  const selectEvent = useCallback(
    (eventId: string, openMobileDetail: boolean) => {
      setSelectedEventId(eventId);
      const event = allEvents.find((item) => item.id === eventId);
      if (event) {
        setCollapsedTurns((previous) => {
          if (!previous.has(event.inputId)) return previous;
          const next = new Set(previous);
          next.delete(event.inputId);
          return next;
        });
        setInspectorMode(
          event.category === 'file_change' && event.executionId !== null
            ? 'patch'
            : 'overview'
        );
      }
      if (openMobileDetail && isNarrow) {
        setMobileDetailOpen(true);
      }
      window.requestAnimationFrame(() => {
        eventRefs.current.get(eventId)?.scrollIntoView({ block: 'nearest' });
      });
    },
    [allEvents, isNarrow]
  );

  const handleSelectEvent = useCallback(
    (eventId: string) => selectEvent(eventId, true),
    [selectEvent]
  );

  const closeMobileDetail = useCallback(() => {
    restoreMobileDetailFocusRef.current = true;
    setMobileDetailOpen(false);
  }, []);

  useEffect(() => {
    if (!isNarrow) setMobileDetailOpen(false);
  }, [isNarrow]);

  useEffect(() => {
    if (!mobileDetailOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const active = document.activeElement;
      if (
        active instanceof Element &&
        active.closest(
          '[role="dialog"], [role="menu"], [data-open-in-app-menu="true"]'
        )
      ) {
        return;
      }
      event.preventDefault();
      closeMobileDetail();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileDetailOpen, closeMobileDetail]);

  useEffect(() => {
    if (!isNarrow || !mobileDetailOpen) return;
    const frame = window.requestAnimationFrame(() => {
      mobileBackButtonRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isNarrow, mobileDetailOpen]);

  useEffect(() => {
    if (mobileDetailOpen || !restoreMobileDetailFocusRef.current) return;
    restoreMobileDetailFocusRef.current = false;
    if (selectedEventId !== null) {
      eventRefs.current.get(selectedEventId)?.focus();
    }
  }, [mobileDetailOpen, selectedEventId]);

  const handleLedgerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      if (visibleEvents.length === 0) return;
      event.preventDefault();
      const currentIndex =
        selectedEvent === null
          ? -1
          : visibleEvents.findIndex((item) => item.id === selectedEvent.id);
      const nextIndex =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? visibleEvents.length - 1
            : event.key === 'ArrowDown'
              ? (currentIndex + 1 + visibleEvents.length) % visibleEvents.length
              : (currentIndex - 1 + visibleEvents.length) % visibleEvents.length;
      const next = visibleEvents[nextIndex];
      if (next === undefined) return;
      selectEvent(next.id, false);
      window.requestAnimationFrame(() => eventRefs.current.get(next.id)?.focus());
    },
    [selectedEvent, visibleEvents, selectEvent]
  );

  const loadSnapshotForExecution = useCallback(
    async (executionId: string, force = false) => {
      if (
        (!force && snapshotsByExecution[executionId]) ||
        snapshotLoadingId === executionId
      ) {
        return;
      }
      const expectedChatId = chatId;
      setSnapshotLoadingId(executionId);
      if (force) {
        setSnapshotsByExecution((prev) => {
          const next = { ...prev };
          delete next[executionId];
          return next;
        });
      }
      setSnapshotErrors((prev) => {
        const next = { ...prev };
        delete next[executionId];
        return next;
      });
      try {
        const snap = await chatApi.getChatTurnSnapshot(expectedChatId, executionId);
        if (activeChatRef.current !== expectedChatId) return;
        setSnapshotsByExecution((prev) => ({
          ...prev,
          [executionId]: snap
        }));
      } catch (err) {
        if (activeChatRef.current !== expectedChatId) return;
        setSnapshotErrors((prev) => ({
          ...prev,
          [executionId]: err instanceof Error ? err.message : '加载改动补丁失败'
        }));
      } finally {
        if (activeChatRef.current === expectedChatId) {
          setSnapshotLoadingId((prev) => (prev === executionId ? null : prev));
        }
      }
    },
    [chatId, snapshotLoadingId, snapshotsByExecution]
  );

  useEffect(() => {
    const event = selectedEvent;
    if (!event?.executionId) return;
    if (event.fileSummary?.source !== 'authoritative') return;
    if (snapshotsByExecution[event.executionId] !== undefined) return;
    if (
      snapshotLoadingId === event.executionId ||
      snapshotErrors[event.executionId] !== undefined
    ) {
      return;
    }
    void loadSnapshotForExecution(event.executionId);
  }, [
    selectedEvent,
    snapshotsByExecution,
    snapshotLoadingId,
    snapshotErrors,
    loadSnapshotForExecution
  ]);

  const hasControlRecords = records.some(
    (record) =>
      record.kind === 'local_command' ||
      record.kind === 'chat.role_switched' ||
      record.kind === 'chat.runtime_handoff'
  );
  if (turns.length === 0 && compactionRecords.length === 0 && !hasControlRecords) {
    return (
      <section className="trajectory-view" aria-label="执行轨迹视图">
        <div className="trajectory-empty">
          <Activity size={24} aria-hidden="true" />
          <h3>暂无执行轨迹</h3>
          <p>发送首条消息后，这里将按时间轴与事件类型投影工具调用、思考链、文件变更与系统事件。</p>
        </div>
      </section>
    );
  }

  const selectedSnapshot = selectedEvent?.executionId
    ? snapshotsByExecution[selectedEvent.executionId]
    : undefined;
  const selectedSnapshotFile =
    selectedSnapshot?.status === 'ready' && selectedEvent?.filePathForDiff
      ? selectedSnapshot.files.find((f) => f.file === selectedEvent.filePathForDiff) ??
        selectedSnapshot.files[0]
      : undefined;
  const selectedRawPayload = selectedEvent
    ? selectedEvent.rawRecords.length === 1
      ? selectedEvent.rawRecords[0]
      : selectedEvent.rawRecords
    : null;

  const selectedEventTouchesWorkspaceFile =
    selectedEvent !== null &&
    (selectedEvent.targetPath !== null || selectedEvent.fileSummary !== null);
  const isMobileDetail = isNarrow && mobileDetailOpen;

  const renderEventRow = (event: TrajectoryEventItem) => {
    const isSelected = selectedEvent?.id === event.id;
    return (
      <li key={event.id}>
        <button
          ref={(el) => {
            if (el) eventRefs.current.set(event.id, el);
            else eventRefs.current.delete(event.id);
          }}
          type="button"
          className={`trajectory-event-row${isSelected ? ' is-selected' : ''}`}
          aria-current={isSelected ? 'true' : undefined}
          onClick={() => handleSelectEvent(event.id)}
        >
          <span
            className={`trajectory-event-row__icon trajectory-event-row__icon--${event.category}`}
          >
            {categoryIcon(event.category)}
          </span>
          <span className="trajectory-event-row__main">
            <span className="trajectory-event-row__title">{event.title}</span>
            {event.subtitle ? (
              <span className="trajectory-event-row__sub">{event.subtitle}</span>
            ) : null}
          </span>
          <span className="trajectory-event-row__right tabular-nums">
            {event.status !== 'completed' ? (
              <span className={`trajectory-status trajectory-status--${event.status}`}>
                {statusPillIcon(event.status)}
                <span>{event.statusLabel}</span>
              </span>
            ) : null}
            <span className="trajectory-event-row__time">{eventTimeLabel(event)}</span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <section className="trajectory-view" aria-label="执行轨迹视图">
      <div className="trajectory-toolbar" role="toolbar" aria-label="轨迹工具栏">
        <p className="trajectory-summary tabular-nums">
          <span className="trajectory-summary__primary">
            <span>{metrics.turnCount} 轮</span>
            <span className="trajectory-summary__sep">·</span>
            <span>{metrics.toolTotal} 次工具</span>
            <span className="trajectory-summary__sep">·</span>
            <span>
              {metrics.changedFilesCount}
              {metrics.changedFilesApproximate ? '+' : ''} 文件
              {metrics.changedFilesCount > 0
                ? ` (+${metrics.totalAdditions} -${metrics.totalDeletions})`
                : ''}
            </span>
          </span>
          {metrics.hasKnownUsage || metrics.failureCount > 0 ? (
            <span className="trajectory-summary__secondary">
              {metrics.hasKnownUsage ? (
                <>
                  <span className="trajectory-summary__sep">·</span>
                  <span>
                    {formatCompactTokens(
                      metrics.inputTokensTotal + metrics.outputTokensTotal
                    )}{' '}
                    tokens
                  </span>
                </>
              ) : null}
              {metrics.failureCount > 0 ? (
                <>
                  <span className="trajectory-summary__sep">·</span>
                  <span className="trajectory-summary__fail">
                    {metrics.failureCount} 失败
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </p>

        <div className="trajectory-segment" role="group" aria-label="按事件类别筛选">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`trajectory-segment__tab${
                categoryFilter === opt.id ? ' is-active' : ''
              }`}
              aria-pressed={categoryFilter === opt.id}
              onClick={() => setCategoryFilter(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="trajectory-toolbar__right">
          <div className="trajectory-search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索轨迹事件"
              placeholder="搜索事件或路径…"
              value={searchQuery}
              spellCheck={false}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery !== '' ? (
              <button
                type="button"
                className="trajectory-search__clear"
                aria-label="清空轨迹搜索"
                onClick={() => setSearchQuery('')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className={`trajectory-system-toggle${
              showSystemEvents ? ' is-active' : ''
            }`}
            aria-label="系统事件"
            aria-pressed={showSystemEvents}
            onClick={() => setShowSystemEvents((current) => !current)}
          >
            <Terminal size={13} aria-hidden="true" />
            <span className="trajectory-system-toggle__label">系统事件</span>
          </button>
        </div>
      </div>

      <div
        className={`trajectory-workspace${isMobileDetail ? ' is-mobile-detail' : ''}`}
      >
        {!isMobileDetail ? (
          <div
            className="trajectory-ledger"
            role="region"
            aria-label="分轮次事件台账"
            onKeyDown={handleLedgerKeyDown}
          >
            {filteredTurnGroups.length === 0 ? (
              <div className="trajectory-ledger__empty">
                <p>当前筛选或搜索条件下没有匹配的轨迹事件。</p>
              </div>
            ) : (
              filteredTurnGroups.map((group) => {
                if (group.groupKind === 'handoff') {
                  return (
                    <div
                      key={group.inputId}
                      className="trajectory-handoff"
                      role="separator"
                      aria-label={group.title}
                    >
                      <span>{group.title}</span>
                    </div>
                  );
                }

                if (group.groupKind === 'command') {
                  return (
                    <div key={group.inputId} className="trajectory-command-group">
                      {group.events.map((event) => {
                        const isSelected = selectedEvent?.id === event.id;
                        return (
                          <button
                            key={event.id}
                            ref={(el) => {
                              if (el) eventRefs.current.set(event.id, el);
                              else eventRefs.current.delete(event.id);
                            }}
                            type="button"
                            className={`trajectory-command-row${
                              isSelected ? ' is-selected' : ''
                            }`}
                            aria-current={isSelected ? 'true' : undefined}
                            onClick={() => handleSelectEvent(event.id)}
                          >
                            <Terminal size={13} aria-hidden="true" />
                            <span className="trajectory-command-row__title">
                              {event.title}
                            </span>
                            {event.status !== 'completed' ? (
                              <span
                                className={`trajectory-status trajectory-status--${event.status}`}
                              >
                                {statusPillIcon(event.status)}
                                <span>{event.statusLabel}</span>
                              </span>
                            ) : null}
                            <span className="trajectory-command-row__time tabular-nums">
                              {eventTimeLabel(event)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                }

                if (group.groupKind === 'system') {
                  return (
                    <div key={group.inputId} className="trajectory-system-group">
                      <p className="trajectory-system-group__label">{group.title}</p>
                      <ul className="trajectory-event-list">
                        {group.events.map(renderEventRow)}
                      </ul>
                    </div>
                  );
                }

                const isCollapsed = collapsedTurns.has(group.inputId);
                const showStatus = group.status !== 'completed';
                return (
                  <section key={group.inputId} className="trajectory-turn">
                    <button
                      type="button"
                      className="trajectory-turn__header"
                      aria-expanded={!isCollapsed}
                      onClick={() => {
                        setCollapsedTurns((prev) => {
                          const next = new Set(prev);
                          if (next.has(group.inputId)) next.delete(group.inputId);
                          else next.add(group.inputId);
                          return next;
                        });
                      }}
                    >
                      <span className="trajectory-turn__index tabular-nums">
                        第 {group.turnNumber} 轮
                      </span>
                      <span className="trajectory-turn__title">{group.title}</span>
                      <span className="trajectory-turn__meta tabular-nums">
                        {showStatus ? (
                          <span
                            className={`trajectory-status trajectory-status--${group.status}`}
                          >
                            {group.statusLabel}
                          </span>
                        ) : null}
                        <span className="trajectory-turn__model">
                          {group.modelLabel}
                        </span>
                        <span className="trajectory-turn__duration">
                          {group.durationMs !== null
                            ? formatVerifiedDuration(group.durationMs)
                            : group.status === 'in_progress'
                              ? group.startIso !== null
                                ? `进行中 · 记录于 ${formatClockTime(group.startIso)}`
                                : '进行中'
                              : group.timeKind === 'recorded_at'
                                ? `记录于 ${formatClockTime(group.startIso)}`
                                : '时间未知'}
                        </span>
                      </span>
                    </button>

                    {!isCollapsed ? (
                      <ul className="trajectory-event-list">
                        {group.events.map(renderEventRow)}
                      </ul>
                    ) : null}
                  </section>
                );
              })
            )}
          </div>
        ) : null}

        {!isNarrow || isMobileDetail ? (
          <aside
            className={`trajectory-inspector${
              isMobileDetail ? ' is-mobile-detail' : ''
            }`}
            aria-label="事件详情检查器"
          >
            {selectedEvent ? (
              <>
                {isNarrow ? (
                  <button
                    type="button"
                    ref={mobileBackButtonRef}
                    className="trajectory-inspector__back"
                    onClick={closeMobileDetail}
                  >
                    <ArrowLeft size={14} aria-hidden="true" />
                    <span>返回轨迹列表</span>
                  </button>
                ) : null}

                <div className="trajectory-inspector__head">
                  <div className="trajectory-inspector__title-group">
                    <div className="trajectory-inspector__badges">
                      <span className="trajectory-inspector__cat">
                        {selectedEvent.categoryLabel}
                      </span>
                      {selectedEvent.status !== 'completed' ? (
                        <span
                          className={`trajectory-status trajectory-status--${selectedEvent.status}`}
                        >
                          {statusPillIcon(selectedEvent.status)}
                          <span>{selectedEvent.statusLabel}</span>
                        </span>
                      ) : null}
                      {selectedEvent.toolCallId ? (
                        <code className="trajectory-inspector__call-id">
                          {selectedEvent.toolCallId}
                        </code>
                      ) : null}
                    </div>
                    <h3>{selectedEvent.title}</h3>
                    <p className="trajectory-inspector__timing tabular-nums">
                      {selectedEvent.durationMs !== null ? (
                        <>
                          <span>开始：{formatClockTime(selectedEvent.startIso)}</span>
                          <span> · </span>
                          <span>
                            耗时：{formatVerifiedDuration(selectedEvent.durationMs)}
                          </span>
                        </>
                      ) : (
                        <span>
                          {selectedEvent.startIso !== null
                            ? `记录于：${formatClockTime(selectedEvent.startIso)}（落库时刻）`
                            : '时间未知'}
                          {selectedEvent.status === 'in_progress'
                            ? ' · 进行中（未完成，不计算耗时）'
                            : ''}
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="trajectory-inspector__actions">
                    {selectedEvent.targetPath &&
                    hasWorkspaceDirectory &&
                    !selectedEvent.workspaceDirectoryChanged ? (
                      <OpenInAppButton
                        chatId={chatId}
                        relativePath={selectedEvent.targetPath}
                        compact
                      />
                    ) : null}
                  </div>
                </div>

                <div
                  className="trajectory-inspector__tabs"
                  role="tablist"
                  aria-label="详情格式切换"
                >
                  {INSPECTOR_TABS.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={inspectorMode === tab.id}
                      className={`trajectory-inspector__tab${
                        inspectorMode === tab.id ? ' is-active' : ''
                      }`}
                      onClick={() => setInspectorMode(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {inspectorMode !== 'json' &&
                selectedEvent.workspaceDirectoryChanged &&
                selectedEventTouchesWorkspaceFile ? (
                  <p className="trajectory-inspector__notice" role="status">
                    <AlertCircle size={13} aria-hidden="true" />
                    <span>
                      工作区目录已变更，无法在当前目录打开历史轮次文件；仅展示历史快照补丁。
                    </span>
                  </p>
                ) : null}

                {inspectorMode === 'json' ? (
                  <div className="trajectory-inspector__json-wrap">
                    <div className="trajectory-inspector__section-head">
                      <span>原始公开 ChatRecord JSON</span>
                      <ChatCopyButton
                        source={JSON.stringify(selectedRawPayload, null, 2)}
                        kind="code"
                      />
                    </div>
                    <pre className="trajectory-inspector__json">
                      {JSON.stringify(selectedRawPayload, null, 2)}
                    </pre>
                  </div>
                ) : inspectorMode === 'patch' ? (
                  <div className="trajectory-inspector__body">
                    {selectedEvent.fileSummary ? (
                      <section className="trajectory-inspector__section">
                        <div className="trajectory-inspector__section-head">
                          <span>
                            {selectedEvent.fileSummary.source === 'observed_tools'
                              ? '工具观测文件操作'
                              : '本轮变更文件列表'}
                          </span>
                          {selectedEvent.executionId &&
                          selectedEvent.fileSummary.source === 'authoritative' ? (
                            <div className="trajectory-inspector__diff-actions">
                              {selectedSnapshot?.status !== 'ready' ? (
                                <button
                                  type="button"
                                  className="quiet-button"
                                  onClick={() => {
                                    if (!selectedEvent.executionId) return;
                                    const force =
                                      snapshotErrors[
                                        selectedEvent.executionId
                                      ] !== undefined ||
                                      selectedSnapshot !== undefined;
                                    void loadSnapshotForExecution(
                                      selectedEvent.executionId,
                                      force
                                    );
                                  }}
                                  disabled={
                                    snapshotLoadingId === selectedEvent.executionId
                                  }
                                >
                                  {snapshotLoadingId === selectedEvent.executionId
                                    ? '加载补丁中…'
                                    : snapshotErrors[selectedEvent.executionId] !==
                                        undefined
                                      ? '重试读取补丁'
                                      : selectedSnapshot !== undefined
                                        ? '重新读取补丁'
                                        : '加载本轮补丁'}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() =>
                                  onOpenDiffInDrawer({
                                    chatId,
                                    executionId: selectedEvent.executionId!,
                                    turnNumber: selectedEvent.turnNumber,
                                    summary: selectedEvent.fileSummary!,
                                    ...(selectedSnapshot
                                      ? { snapshot: selectedSnapshot }
                                      : {}),
                                    ...(selectedEvent.filePathForDiff
                                      ? {
                                          initialFilePath:
                                            selectedEvent.filePathForDiff
                                        }
                                      : {}),
                                    ...(selectedEvent.workspaceDirectoryChanged
                                      ? { workspaceDirectoryChanged: true }
                                      : {})
                                  })
                                }
                              >
                                <span>在变更对比面板打开</span>
                                <ArrowUpRight size={12} aria-hidden="true" />
                              </button>
                            </div>
                          ) : null}
                        </div>

                        {selectedEvent.fileSummary.source === 'observed_tools' ? (
                          <p className="trajectory-inspector__notice" role="status">
                            <AlertCircle size={13} aria-hidden="true" />
                            <span>
                              工具观测到的文件操作；最终工作区快照以本轮改动卡片为准。
                            </span>
                          </p>
                        ) : null}
                        <ul className="trajectory-inspector__file-list">
                          {selectedEvent.fileSummary.files.map((file) => (
                            <li
                              key={file.file}
                              className="trajectory-inspector__file-item"
                            >
                              <code className="trajectory-inspector__file-path">
                                {file.file}
                              </code>
                              <span className="trajectory-inspector__file-stats tabular-nums">
                                +{file.additions} -{file.deletions}
                              </span>
                              {hasWorkspaceDirectory &&
                              !selectedEvent.workspaceDirectoryChanged ? (
                                <OpenInAppButton
                                  chatId={chatId}
                                  relativePath={file.file}
                                  compact
                                />
                              ) : null}
                            </li>
                          ))}
                        </ul>

                        {selectedEvent.executionId &&
                        snapshotErrors[selectedEvent.executionId] ? (
                          <p className="trajectory-inspector__note" role="status">
                            {snapshotErrors[selectedEvent.executionId]}
                          </p>
                        ) : null}
                        {selectedSnapshot && selectedSnapshot.status !== 'ready' ? (
                          <p className="trajectory-inspector__note" role="status">
                            当前执行快照暂不可用（{selectedSnapshot.reasonCode}）。
                          </p>
                        ) : null}
                        {selectedSnapshot?.status === 'ready' &&
                        (selectedSnapshot.truncated ||
                          selectedSnapshotFile?.patchStatus === 'truncated') ? (
                          <p className="trajectory-inspector__note" role="status">
                            补丁内容过长已截断，完整变更请在本地编辑器查看。
                          </p>
                        ) : null}
                        {selectedSnapshot?.status === 'ready' &&
                        selectedSnapshotFile?.patchStatus === 'omitted' ? (
                          <p className="trajectory-inspector__note" role="status">
                            补丁正文已省略（二进制文件或超过单轮快照上限）。
                          </p>
                        ) : null}

                        {selectedEvent.fileSummary.source === 'authoritative' &&
                        selectedSnapshotFile?.patch ? (
                          <UnifiedDiffView
                            patch={selectedSnapshotFile.patch}
                            filePath={selectedSnapshotFile.file}
                          />
                        ) : null}
                        {selectedEvent.fileSummary.source === 'authoritative' &&
                        selectedSnapshot?.status === 'ready' &&
                        selectedSnapshotFile === undefined ? (
                          <p className="trajectory-inspector__hint">
                            本轮快照没有可展示的补丁正文。
                          </p>
                        ) : null}
                      </section>
                    ) : (
                      <p className="trajectory-inspector__hint">
                        该事件没有文件改动。
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="trajectory-inspector__body">
                    {selectedEvent.toolIdentityNote ? (
                      <p className="trajectory-inspector__notice" role="status">
                        <AlertCircle size={13} aria-hidden="true" />
                        <span>{selectedEvent.toolIdentityNote}</span>
                      </p>
                    ) : null}

                    {directory ? (
                      <div className="trajectory-inspector__meta-line">
                        <FolderGit2 size={13} aria-hidden="true" />
                        <span className="mono">{directory}</span>
                        {selectedEvent.targetPath ? (
                          <code className="trajectory-inspector__path">
                            {selectedEvent.targetPath}
                          </code>
                        ) : null}
                      </div>
                    ) : null}

                    {selectedEvent.fileSummary ? (
                      <section className="trajectory-inspector__section">
                        <div className="trajectory-inspector__section-head">
                          <span>文件改动</span>
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => setInspectorMode('patch')}
                          >
                            查看补丁对比
                          </button>
                        </div>
                        <p className="trajectory-inspector__summary-line tabular-nums">
                          {selectedEvent.fileSummary.fileCount} 个文件 (+
                          {selectedEvent.fileSummary.additions} -
                          {selectedEvent.fileSummary.deletions})
                        </p>
                      </section>
                    ) : null}

                    {selectedEvent.textBody !== null ? (
                      <section className="trajectory-inspector__section">
                        <div className="trajectory-inspector__section-head">
                          <span>文本内容</span>
                          <ChatCopyButton
                            source={selectedEvent.textBody}
                            kind="reply"
                          />
                        </div>
                        <pre className="trajectory-inspector__pre">
                          {selectedEvent.textBody}
                        </pre>
                      </section>
                    ) : null}

                    {selectedEvent.inputPreview ? (
                      <section className="trajectory-inspector__section">
                        <div className="trajectory-inspector__section-head">
                          <span>
                            输入参数 ·{' '}
                            {previewStateLabel(selectedEvent.inputPreview.state)}
                          </span>
                          {selectedEvent.inputPreview.state === 'available' &&
                          selectedEvent.inputPreview.text ? (
                            <ChatCopyButton
                              source={selectedEvent.inputPreview.text}
                              kind="code"
                            />
                          ) : null}
                        </div>
                        <pre className="trajectory-inspector__pre">
                          {selectedEvent.inputPreview.state === 'available' &&
                          selectedEvent.inputPreview.text
                            ? selectedEvent.inputPreview.text
                            : `内容状态：${previewStateLabel(
                                selectedEvent.inputPreview.state
                              )}`}
                        </pre>
                      </section>
                    ) : null}

                    {selectedEvent.outputPreview ? (
                      <section className="trajectory-inspector__section">
                        <div className="trajectory-inspector__section-head">
                          <span>
                            输出结果 ·{' '}
                            {previewStateLabel(selectedEvent.outputPreview.state)}
                          </span>
                          {selectedEvent.outputPreview.state === 'available' &&
                          selectedEvent.outputPreview.text ? (
                            <ChatCopyButton
                              source={selectedEvent.outputPreview.text}
                              kind="code"
                            />
                          ) : null}
                        </div>
                        <pre className="trajectory-inspector__pre">
                          {selectedEvent.outputPreview.state === 'available' &&
                          selectedEvent.outputPreview.text
                            ? selectedEvent.outputPreview.text
                            : `内容状态：${previewStateLabel(
                                selectedEvent.outputPreview.state
                              )}`}
                        </pre>
                      </section>
                    ) : null}

                    {selectedEvent.errorPreview &&
                    selectedEvent.errorPreview.state !== 'missing' ? (
                      <section className="trajectory-inspector__section trajectory-inspector__section--error">
                        <div className="trajectory-inspector__section-head">
                          <span>
                            错误信息 ·{' '}
                            {previewStateLabel(selectedEvent.errorPreview.state)}
                          </span>
                        </div>
                        <pre className="trajectory-inspector__pre">
                          {selectedEvent.errorPreview.state === 'available'
                            ? selectedEvent.errorPreview.text
                            : `内容状态：${previewStateLabel(
                                selectedEvent.errorPreview.state
                              )}`}
                        </pre>
                      </section>
                    ) : null}

                    {selectedEvent.snapshot || selectedEvent.usage ? (
                      <section className="trajectory-inspector__section">
                        <div className="trajectory-inspector__section-head">
                          <span>模型与用量遥测</span>
                        </div>
                        <dl className="trajectory-inspector__telemetry">
                          {selectedEvent.snapshot ? (
                            <>
                              <div>
                                <dt>请求模型</dt>
                                <dd className="mono">
                                  {selectedEvent.snapshot.requestedModel.providerId} /{' '}
                                  {selectedEvent.snapshot.requestedModel.modelId}
                                </dd>
                              </div>
                              <div>
                                <dt>实际模型</dt>
                                <dd className="mono">
                                  {selectedEvent.snapshot.reportedModel
                                    ? `${selectedEvent.snapshot.reportedModel.providerId} / ${selectedEvent.snapshot.reportedModel.modelId}`
                                    : '未核验'}
                                </dd>
                              </div>
                            </>
                          ) : null}
                          {selectedEvent.usage?.tokens ? (
                            <>
                              <div>
                                <dt>输入 Token</dt>
                                <dd className="tabular-nums">
                                  {formatUsageNumber(
                                    selectedEvent.usage.tokens.input
                                  )}
                                </dd>
                              </div>
                              <div>
                                <dt>输出 Token</dt>
                                <dd className="tabular-nums">
                                  {formatUsageNumber(
                                    selectedEvent.usage.tokens.output
                                  )}
                                </dd>
                              </div>
                              {selectedEvent.usage.tokens.reasoning !== undefined ? (
                                <div>
                                  <dt>推理 Token</dt>
                                  <dd className="tabular-nums">
                                    {formatUsageNumber(
                                      selectedEvent.usage.tokens.reasoning
                                    )}
                                  </dd>
                                </div>
                              ) : null}
                              {selectedEvent.usage.tokens.cacheRead !== undefined ? (
                                <div>
                                  <dt>缓存读取</dt>
                                  <dd className="tabular-nums">
                                    {formatUsageNumber(
                                      selectedEvent.usage.tokens.cacheRead
                                    )}
                                  </dd>
                                </div>
                              ) : null}
                            </>
                          ) : null}
                        </dl>
                      </section>
                    ) : null}
                  </div>
                )}
              </>
            ) : (
              <div className="trajectory-empty">
                <MessageSquare size={20} aria-hidden="true" />
                <p>在左侧选择一条事件查看详情。</p>
              </div>
            )}
          </aside>
        ) : null}
      </div>
    </section>
  );
}
