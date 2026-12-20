import * as React from 'react';
import {
  Columns3,
  GitBranch,
  GitCompareArrows,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  UserPlus
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage, openSse } from '../../shared/api';
import { formatTime, shortPath } from '../../shared/format';
import type {
  AgentProfile,
  AuthMode,
  BlackboardEntry,
  DecisionGate,
  OrchestrationSseEvent,
  RolesResponse,
  RuntimeOverviewEntry,
  RuntimesListResponse,
  TaskRecord,
  TaskSpaceSnapshot,
  TaskSpaceSeat,
  TaskSpaceSummary,
  TaskSpaceListResponse,
  TaskSpaceDiffResponse,
  WorkspaceLease
} from '../../shared/types';
import {
  Avatar,
  EmptyState,
  Modal,
  Pick,
  RuntimeBadge,
  SearchBox,
  Spinner,
  askConfirm,
  notice,
  type PickOption
} from '../../shared/ui';

export interface TaskSpacePanelProps {
  readonly authMode: AuthMode;
  readonly openCreateNonce?: number;
}

interface SeatChoiceState {
  readonly key: 'manager' | 'coder' | 'reviewer' | 'qa';
  readonly label: string;
  readonly checked: boolean;
  readonly runtimeId: string;
}

const SEAT_PRESETS: readonly { key: SeatChoiceState['key']; label: string }[] = [
  { key: 'manager', label: '项目总管 (manager)' },
  { key: 'coder', label: '全栈开发 (coder)' },
  { key: 'reviewer', label: '代码审查 (reviewer · 只读)' },
  { key: 'qa', label: '测试验证 (qa)' }
];

const GATE_KIND_LABELS: Readonly<Record<DecisionGate['kind'], string>> = {
  approval: '审批门禁',
  clarification: '澄清门禁',
  review: '审查门禁',
  escalation: '升级门禁'
};

const STATUS_LABELS: Readonly<Record<TaskRecord['status'], string>> = {
  pending: '待推进',
  ready: '待推进',
  in_progress: '进行中',
  in_review: '待审查',
  completed: '已完成',
  failed: '失败',
  blocked: '阻塞',
  cancelled: '已取消'
};

function convergenceLabel(value: TaskSpaceSnapshot['convergence']): string {
  switch (value) {
    case 'all_done':
      return '全部完成';
    case 'active':
      return '推进中';
    case 'blocked':
      return '存在阻塞';
    default:
      return '空';
  }
}

function TaskPatchView(props: { readonly diff: TaskSpaceDiffResponse }): React.ReactElement {
  const diff = props.diff;
  const lines = diff.patch.split('\n');
  return (
    <div className="col">
      <div className="row wrap">
        <span className="chip">
          base {diff.baseCommit ? diff.baseCommit.slice(0, 8) : '—'} → head{' '}
          {diff.headCommit ? diff.headCommit.slice(0, 8) : '—'}
        </span>
        <span className="chip ok">+{diff.diffStat.totalAdditions}</span>
        <span className="chip bad">-{diff.diffStat.totalDeletions}</span>
        {diff.patchTruncated ? <span className="chip warn">Patch 已截断 256 KiB</span> : null}
      </div>
      {diff.diffStat.changedFiles.length > 0 ? (
        <div className="col">
          {diff.diffStat.changedFiles.map((file) => (
            <div className="row between wrap" key={file.path}>
              <span className="mono small truncate">{file.path}</span>
              <div className="row">
                <span className="chip">{file.status}</span>
                <span className="chip ok">+{file.additions}</span>
                <span className="chip bad">-{file.deletions}</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <span className="small muted">diffStat 未报告变更文件。</span>
      )}
      {diff.patch.trim().length > 0 ? (
        <pre className="diff-view" aria-label="Task Worktree Unified Patch">
          {lines.map((line, index) => {
            const cls =
              line.startsWith('+++') || line.startsWith('---')
                ? 'meta'
                : line.startsWith('@@')
                  ? 'hunk'
                  : line.startsWith('+')
                    ? 'add'
                    : line.startsWith('-')
                      ? 'del'
                      : line.startsWith('diff ') || line.startsWith('index ')
                        ? 'meta'
                        : 'ctx';
            return (
              <span className={`diff-line ${cls}`} key={index}>
                {line}
                {'\n'}
              </span>
            );
          })}
        </pre>
      ) : (
        <EmptyState title="暂无 Unified Patch" hint="该任务可能尚未产生工作区差异。" />
      )}
    </div>
  );
}

function GateDecisionCard(props: {
  readonly gate: DecisionGate;
  readonly busy: boolean;
  readonly onResolve: (
    gateId: string,
    status: 'approved' | 'rejected',
    resolution: string,
    chosenOption?: string
  ) => void;
}): React.ReactElement {
  const [resolution, setResolution] = React.useState('');
  const [chosenOption, setChosenOption] = React.useState('');
  const options = props.gate.options ?? [];
  return (
    <div className="gate-card" data-gate-id={props.gate.gateId}>
      <div className="row between wrap">
        <div className="row wrap">
          <span className="chip warn">{GATE_KIND_LABELS[props.gate.kind]}</span>
          <strong>{props.gate.question}</strong>
        </div>
        <span className="small muted">
          {props.gate.requestedBySeatId ? `发起席位：${props.gate.requestedBySeatId}` : ''}
          {props.gate.taskId ? ` · 任务 ${props.gate.taskId}` : ''}
        </span>
      </div>
      {options.length > 0 ? (
        <div className="gate-options">
          {options.map((option) => (
            <button
              key={option}
              type="button"
              className={`chip chip-button ${chosenOption === option ? 'active' : ''}`}
              onClick={() => setChosenOption(option)}
            >
              {option}
            </button>
          ))}
        </div>
      ) : null}
      <textarea
        className="textarea"
        aria-label={`门禁 ${props.gate.gateId} 拍板说明`}
        placeholder="填写拍板说明 / 修改意见（可选）"
        value={resolution}
        onChange={(event) => setResolution(event.target.value)}
      />
      <div className="row wrap">
        <button
          type="button"
          className="btn primary"
          disabled={props.busy}
          onClick={() =>
            props.onResolve(
              props.gate.gateId,
              'approved',
              resolution.trim() || '批准',
              chosenOption || undefined
            )
          }
        >
          批准 (Approve)
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={props.busy}
          onClick={() =>
            props.onResolve(
              props.gate.gateId,
              'rejected',
              resolution.trim() || '驳回',
              chosenOption || undefined
            )
          }
        >
          驳回 (Reject)
        </button>
      </div>
    </div>
  );
}

export function TaskSpacePanel(props: TaskSpacePanelProps): React.ReactElement {
  const [spaces, setSpaces] = React.useState<TaskSpaceSummary[]>([]);
  const [loadingSpaces, setLoadingSpaces] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [selectedSpaceId, setSelectedSpaceId] = React.useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [snapshot, setSnapshot] = React.useState<TaskSpaceSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = React.useState(false);
  const [latestEvent, setLatestEvent] = React.useState<string | null>(null);
  const [profiles, setProfiles] = React.useState<AgentProfile[]>([]);
  const [runtimes, setRuntimes] = React.useState<RuntimeOverviewEntry[]>([]);
  const [gateBusyId, setGateBusyId] = React.useState<string | null>(null);

  const [newSpaceOpen, setNewSpaceOpen] = React.useState(false);
  const [newTitle, setNewTitle] = React.useState('');
  const [newProjectPath, setNewProjectPath] = React.useState('');
  const [newObjective, setNewObjective] = React.useState('');
  const [seatChoices, setSeatChoices] = React.useState<SeatChoiceState[]>(() =>
    SEAT_PRESETS.map((preset) => ({
      key: preset.key,
      label: preset.label,
      checked: true,
      runtimeId: 'codex'
    }))
  );
  const [creatingSpace, setCreatingSpace] = React.useState(false);

  const [taskModalOpen, setTaskModalOpen] = React.useState(false);
  const [taskTitle, setTaskTitle] = React.useState('');
  const [taskSpec, setTaskSpec] = React.useState('');
  const [taskDeps, setTaskDeps] = React.useState<string[]>([]);
  const [taskAssignee, setTaskAssignee] = React.useState('');
  const [taskRequiresReview, setTaskRequiresReview] = React.useState(true);
  const [taskSaving, setTaskSaving] = React.useState(false);

  const [seatModalOpen, setSeatModalOpen] = React.useState(false);
  const [seatEditingId, setSeatEditingId] = React.useState<string | null>(null);
  const [seatProfileId, setSeatProfileId] = React.useState('coder');
  const [seatName, setSeatName] = React.useState('');
  const [seatRoleTitle, setSeatRoleTitle] = React.useState('');
  const [seatRuntimeId, setSeatRuntimeId] = React.useState('codex');
  const [seatModel, setSeatModel] = React.useState('');
  const [seatSaving, setSeatSaving] = React.useState(false);

  const [dispatchTaskId, setDispatchTaskId] = React.useState<string | null>(null);
  const [dispatchSeatId, setDispatchSeatId] = React.useState('');
  const [dispatchIsolation, setDispatchIsolation] = React.useState<'worktree' | 'shared'>('worktree');
  const [dispatchBranch, setDispatchBranch] = React.useState('');
  const [dispatchBusy, setDispatchBusy] = React.useState(false);
  const [dispatchError, setDispatchError] = React.useState<string | null>(null);

  const [reviewTaskId, setReviewTaskId] = React.useState<string | null>(null);
  const [reviewSeatId, setReviewSeatId] = React.useState('');
  const [reviewInstructions, setReviewInstructions] = React.useState('');
  const [reviewBusy, setReviewBusy] = React.useState(false);

  const [diffTaskId, setDiffTaskId] = React.useState<string | null>(null);
  const [diffData, setDiffData] = React.useState<TaskSpaceDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = React.useState(false);
  const [diffError, setDiffError] = React.useState<string | null>(null);

  const [gateModalOpen, setGateModalOpen] = React.useState(false);
  const [gateKind, setGateKind] =
    React.useState<'approval' | 'clarification' | 'review' | 'escalation'>('approval');
  const [gateQuestion, setGateQuestion] = React.useState('');
  const [gateOptions, setGateOptions] = React.useState('');
  const [gateTaskId, setGateTaskId] = React.useState('');
  const [gateCreating, setGateCreating] = React.useState(false);

  const [blackboardOpen, setBlackboardOpen] = React.useState(false);
  const [blackboardKey, setBlackboardKey] = React.useState('');
  const [blackboardValue, setBlackboardValue] = React.useState('{\n  \n}');
  const [blackboardExpectedRevision, setBlackboardExpectedRevision] = React.useState<number | undefined>(
    undefined
  );
  const [blackboardBusy, setBlackboardBusy] = React.useState(false);

  const loadSpaces = React.useCallback(async (): Promise<void> => {
    setLoadingSpaces(true);
    try {
      const response = await apiFetch<TaskSpaceListResponse>('/api/task-spaces');
      setSpaces(response.spaces);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoadingSpaces(false);
    }
  }, []);

  const loadSnapshot = React.useCallback(async (spaceId: string): Promise<void> => {
    setSnapshotLoading(true);
    try {
      const response = await apiFetch<TaskSpaceSnapshot>(
        `/api/task-spaces/${encodeURIComponent(spaceId)}`
      );
      setSnapshot(response);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSnapshotLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadSpaces();
    void (async () => {
      const [rolesRes, runtimesRes] = await Promise.allSettled([
        apiFetch<RolesResponse>('/api/roles'),
        apiFetch<RuntimesListResponse>('/api/runtimes')
      ]);
      if (rolesRes.status === 'fulfilled') setProfiles(rolesRes.value.roles);
      if (runtimesRes.status === 'fulfilled') setRuntimes(runtimesRes.value.runtimes);
    })();
  }, [loadSpaces]);

  React.useEffect(() => {
    if (props.openCreateNonce && props.openCreateNonce > 0) {
      setNewSpaceOpen(true);
    }
  }, [props.openCreateNonce]);

  React.useEffect(() => {
    if (!selectedSpaceId) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const handle = openSse<OrchestrationSseEvent>(
      `/api/task-spaces/${encodeURIComponent(selectedSpaceId)}/events`,
      (event) => {
        setLatestEvent(`${event.kind} · ${event.timestamp ? formatTime(event.timestamp) : ''}`);
        if (
          event.kind === 'seat_text_delta' ||
          event.kind === 'seat_tool_call' ||
          event.kind === 'seat_status'
        ) {
          return;
        }
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void loadSnapshot(selectedSpaceId);
          void loadSpaces();
        }, 160);
      }
    );
    return () => {
      handle.close();
      if (refreshTimer !== null) clearTimeout(refreshTimer);
    };
  }, [selectedSpaceId, loadSnapshot, loadSpaces]);

  const selectSpace = (space: TaskSpaceSummary): void => {
    setSelectedSpaceId(space.spaceId);
    setMobileDetailOpen(true);
    setSnapshot(null);
    setLatestEvent(null);
    void loadSnapshot(space.spaceId);
  };

  const filteredSpaces = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return spaces;
    return spaces.filter(
      (space) =>
        space.title.toLowerCase().includes(keyword) ||
        space.projectPath.toLowerCase().includes(keyword)
    );
  }, [spaces, query]);

  const runtimeOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const runtime of runtimes) {
      map.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
    }
    for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh']) {
      if (!map.has(fallback)) map.set(fallback, fallback);
    }
    return [...map.entries()].map(([id, name]) => ({ value: id, label: `${name} (${id})` }));
  }, [runtimes]);

  const profileOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const options = profiles.map((profile) => ({
      value: profile.id,
      label: `${profile.name} (${profile.id})${profile.permissions?.mode === 'read-only' ? ' · 只读' : ''}`
    }));
    for (const fallback of ['manager', 'coder', 'reviewer', 'qa']) {
      if (!options.some((option) => option.value === fallback)) {
        options.push({ value: fallback, label: fallback });
      }
    }
    return options;
  }, [profiles]);

  const createSpace = async (): Promise<void> => {
    if (newTitle.trim().length === 0) {
      notice('请填写任务空间标题', 'warn');
      return;
    }
    if (newProjectPath.trim().length === 0) {
      notice('请填写项目 Git 目录 projectPath', 'warn');
      return;
    }
    setCreatingSpace(true);
    try {
      const initialSeats = seatChoices
        .filter((choice) => choice.checked)
        .map((choice) => ({
          profileId: choice.key,
          runtimeId: choice.key === 'reviewer' ? 'codex' : choice.runtimeId
        }));
      const response = await apiRequest<TaskSpaceSnapshot>('POST', '/api/task-spaces', {
        title: newTitle.trim(),
        projectPath: newProjectPath.trim(),
        ...(newObjective.trim().length > 0 ? { objective: newObjective.trim() } : {}),
        ...(initialSeats.length > 0 ? { initialSeats } : {})
      });
      setNewSpaceOpen(false);
      setNewTitle('');
      setNewProjectPath('');
      setNewObjective('');
      setSnapshot(response);
      setSelectedSpaceId(response.spaceId);
      setMobileDetailOpen(true);
      await loadSpaces();
      notice('任务空间已创建', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setCreatingSpace(false);
    }
  };

  const patchSpace = async (spaceId: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      const response = await apiRequest<TaskSpaceSnapshot>(
        'PATCH',
        `/api/task-spaces/${encodeURIComponent(spaceId)}`,
        payload
      );
      setSnapshot(response);
      await loadSpaces();
      notice('任务空间状态已更新', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const deleteSpace = async (space: TaskSpaceSummary): Promise<void> => {
    const confirmed = await askConfirm({
      title: '删除任务空间',
      message: `确定停止并删除任务空间「${space.title}」吗？运行状态与黑板记录将被清理。`,
      confirmLabel: '删除空间',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/task-spaces/${encodeURIComponent(space.spaceId)}`);
      setSpaces((previous) => previous.filter((entry) => entry.spaceId !== space.spaceId));
      if (selectedSpaceId === space.spaceId) {
        setSelectedSpaceId(null);
        setSnapshot(null);
        setMobileDetailOpen(false);
      }
      notice('任务空间已删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const openTaskModal = (): void => {
    setTaskTitle('');
    setTaskSpec('');
    setTaskDeps([]);
    setTaskAssignee('');
    setTaskRequiresReview(true);
    setTaskModalOpen(true);
  };

  const createTask = async (): Promise<void> => {
    if (!snapshot) return;
    if (taskTitle.trim().length === 0) {
      notice('请填写任务标题', 'warn');
      return;
    }
    if (taskSpec.trim().length === 0) {
      notice('请填写任务规格 spec', 'warn');
      return;
    }
    setTaskSaving(true);
    try {
      await apiRequest(
        'POST',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/tasks`,
        {
          title: taskTitle.trim(),
          spec: taskSpec.trim(),
          ...(taskDeps.length > 0 ? { deps: taskDeps } : {}),
          ...(taskAssignee ? { assigneeSeatId: taskAssignee } : {}),
          requiresReview: taskRequiresReview
        }
      );
      setTaskModalOpen(false);
      notice('任务已创建', 'ok');
      await loadSnapshot(snapshot.spaceId);
      await loadSpaces();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setTaskSaving(false);
    }
  };

  const openAddSeat = (): void => {
    setSeatEditingId(null);
    setSeatProfileId('coder');
    setSeatName('');
    setSeatRoleTitle('');
    setSeatRuntimeId('codex');
    setSeatModel('');
    setSeatModalOpen(true);
  };

  const openEditSeat = (seat: TaskSpaceSeat): void => {
    setSeatEditingId(seat.seatId);
    setSeatProfileId(seat.profileId ?? seat.seatId);
    setSeatName(seat.name);
    setSeatRoleTitle(seat.roleTitle ?? '');
    setSeatRuntimeId(seat.runtimeId);
    setSeatModel(seat.model ?? '');
    setSeatModalOpen(true);
  };

  const saveSeat = async (): Promise<void> => {
    if (!snapshot) return;
    setSeatSaving(true);
    try {
      if (seatEditingId) {
        await apiRequest(
          'PATCH',
          `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/seats/${encodeURIComponent(seatEditingId)}`,
          {
            ...(seatName.trim().length > 0 ? { name: seatName.trim() } : {}),
            ...(seatRoleTitle.trim().length > 0 ? { roleTitle: seatRoleTitle.trim() } : {}),
            runtimeId: seatRuntimeId,
            model: seatModel.trim()
          }
        );
        notice('席位已更新', 'ok');
      } else {
        const profile = profiles.find((entry) => entry.id === seatProfileId);
        await apiRequest(
          'POST',
          `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/seats`,
          {
            profileId: seatProfileId,
            name: seatName.trim() || profile?.name || seatProfileId,
            ...(seatRoleTitle.trim().length > 0 ? { roleTitle: seatRoleTitle.trim() } : {}),
            runtimeId: seatRuntimeId,
            ...(seatModel.trim().length > 0 ? { model: seatModel.trim() } : {})
          }
        );
        notice('席位已添加', 'ok');
      }
      setSeatModalOpen(false);
      await loadSnapshot(snapshot.spaceId);
      await loadSpaces();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSeatSaving(false);
    }
  };

  const toggleSeatHold = async (seat: TaskSpaceSeat): Promise<void> => {
    if (!snapshot) return;
    try {
      await apiRequest(
        'PATCH',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/seats/${encodeURIComponent(seat.seatId)}`,
        { onHold: !seat.onHold }
      );
      notice(seat.onHold ? '已恢复席位唤醒' : '已暂停席位', 'ok');
      await loadSnapshot(snapshot.spaceId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const openDispatch = (task: TaskRecord): void => {
    setDispatchTaskId(task.taskId);
    setDispatchSeatId(task.assigneeSeatId ?? snapshot?.seats[0]?.seatId ?? '');
    setDispatchIsolation('worktree');
    setDispatchBranch('');
    setDispatchError(null);
  };

  const submitDispatch = async (): Promise<void> => {
    if (!snapshot || !dispatchTaskId) return;
    if (!dispatchSeatId) {
      setDispatchError('请选择执行席位');
      return;
    }
    setDispatchBusy(true);
    setDispatchError(null);
    try {
      await apiRequest(
        'POST',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/tasks/${encodeURIComponent(dispatchTaskId)}/dispatch`,
        {
          seatId: dispatchSeatId,
          isolation: dispatchIsolation,
          ...(dispatchBranch.trim().length > 0 ? { branchName: dispatchBranch.trim() } : {})
        }
      );
      setDispatchTaskId(null);
      notice('任务已派发到席位', 'ok');
      await loadSnapshot(snapshot.spaceId);
      await loadSpaces();
    } catch (error) {
      setDispatchError(errorMessage(error));
      notice(errorMessage(error), 'bad');
    } finally {
      setDispatchBusy(false);
    }
  };

  const openReviewDispatch = (task: TaskRecord): void => {
    if (!snapshot) return;
    const preferred = snapshot.seats.find(
      (seat) =>
        seat.profileId === 'reviewer' ||
        seat.permissions?.mode === 'read-only' ||
        seat.profile?.permissions?.mode === 'read-only'
    );
    setReviewTaskId(task.taskId);
    setReviewSeatId(preferred?.seatId ?? snapshot.seats[0]?.seatId ?? '');
    setReviewInstructions('');
  };

  const submitReviewDispatch = async (): Promise<void> => {
    if (!snapshot || !reviewTaskId) return;
    if (!reviewSeatId) {
      notice('请选择审查席位', 'warn');
      return;
    }
    setReviewBusy(true);
    try {
      await apiRequest(
        'POST',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/tasks/${encodeURIComponent(reviewTaskId)}/dispatch-review`,
        {
          reviewerSeatId: reviewSeatId,
          ...(reviewInstructions.trim().length > 0 ? { instructions: reviewInstructions.trim() } : {})
        }
      );
      setReviewTaskId(null);
      notice('已派发只读代码审查', 'ok');
      await loadSnapshot(snapshot.spaceId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setReviewBusy(false);
    }
  };

  const openDiff = async (task: TaskRecord): Promise<void> => {
    if (!snapshot) return;
    setDiffTaskId(task.taskId);
    setDiffData(null);
    setDiffError(null);
    setDiffLoading(true);
    try {
      const response = await apiFetch<TaskSpaceDiffResponse>(
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/tasks/${encodeURIComponent(task.taskId)}/diff`
      );
      setDiffData(response);
    } catch (error) {
      setDiffError(errorMessage(error));
    } finally {
      setDiffLoading(false);
    }
  };

  const patchTask = async (
    taskId: string,
    payload: Record<string, unknown>,
    successMessage: string
  ): Promise<void> => {
    if (!snapshot) return;
    try {
      await apiRequest(
        'PATCH',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/tasks/${encodeURIComponent(taskId)}`,
        payload
      );
      notice(successMessage, 'ok');
      await loadSnapshot(snapshot.spaceId);
      await loadSpaces();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const resolveGate = async (
    gateId: string,
    status: 'approved' | 'rejected',
    resolution: string,
    chosenOption?: string
  ): Promise<void> => {
    if (!snapshot) return;
    setGateBusyId(gateId);
    try {
      await apiRequest(
        'POST',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/gates/${encodeURIComponent(gateId)}/resolve`,
        {
          status,
          resolution,
          ...(chosenOption ? { chosenOption } : {}),
          resolvedBy: 'human'
        }
      );
      notice(status === 'approved' ? '已批准并唤醒相关席位' : '已驳回并退回处理', 'ok');
      await loadSnapshot(snapshot.spaceId);
      await loadSpaces();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setGateBusyId(null);
    }
  };

  const openGateModal = (taskId?: string): void => {
    setGateKind('approval');
    setGateQuestion('');
    setGateOptions('yes, no');
    setGateTaskId(taskId ?? '');
    setGateModalOpen(true);
  };

  const createGate = async (): Promise<void> => {
    if (!snapshot) return;
    if (gateQuestion.trim().length === 0) {
      notice('请填写门禁问题', 'warn');
      return;
    }
    setGateCreating(true);
    try {
      const options = gateOptions
        .split(/[,\n]/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      await apiRequest('POST', `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/gates`, {
        kind: gateKind,
        question: gateQuestion.trim(),
        ...(options.length > 0 ? { options } : {}),
        ...(gateTaskId ? { taskId: gateTaskId } : {})
      });
      setGateModalOpen(false);
      notice('已发起人工门禁', 'ok');
      await loadSnapshot(snapshot.spaceId);
      await loadSpaces();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setGateCreating(false);
    }
  };

  const openBlackboard = (): void => {
    setBlackboardKey('');
    setBlackboardValue('{\n  \n}');
    setBlackboardExpectedRevision(undefined);
    setBlackboardOpen(true);
  };

  const saveBlackboard = async (): Promise<void> => {
    if (!snapshot) return;
    const key = blackboardKey.trim();
    if (key.length === 0) {
      notice('请填写黑板 key', 'warn');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(blackboardValue);
    } catch {
      notice('黑板 value 必须是合法 JSON', 'warn');
      return;
    }
    setBlackboardBusy(true);
    try {
      await apiRequest(
        'PUT',
        `/api/task-spaces/${encodeURIComponent(snapshot.spaceId)}/blackboard/${encodeURIComponent(key)}`,
        {
          value: parsed,
          authorSeatId: 'human',
          ...(blackboardExpectedRevision !== undefined
            ? { expectedRevision: blackboardExpectedRevision }
            : {})
        }
      );
      notice('方案黑板已更新', 'ok');
      setBlackboardOpen(false);
      await loadSnapshot(snapshot.spaceId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBlackboardBusy(false);
    }
  };

  const selectedSpaceSummary = spaces.find((space) => space.spaceId === selectedSpaceId) ?? null;
  const tasks = snapshot?.tasks ?? [];
  const seats = snapshot?.seats ?? [];
  const pendingGates = (snapshot?.gates ?? []).filter((gate) => gate.status === 'pending');
  const running = snapshot?.isRunning ?? selectedSpaceSummary?.running ?? false;

  const seatById = (seatId: string | undefined): TaskSpaceSeat | null =>
    seatId ? seats.find((seat) => seat.seatId === seatId) ?? null : null;

  const leaseForTask = (task: TaskRecord): WorkspaceLease | null => {
    if (task.worktreeLease) return task.worktreeLease;
    const dispatch =
      task.latestDispatch ??
      (task.latestDispatchId
        ? snapshot?.dispatches.find((entry) => entry.dispatchId === task.latestDispatchId)
        : undefined);
    if (dispatch?.worktreeLeaseId) {
      return (
        snapshot?.worktreeLeases.find((lease) => lease.leaseId === dispatch.worktreeLeaseId) ?? null
      );
    }
    return null;
  };

  const taskLanes: readonly { readonly id: string; readonly title: string; readonly tasks: TaskRecord[] }[] = [
    {
      id: 'backlog',
      title: '待推进',
      tasks: tasks.filter((task) => task.status === 'pending' || task.status === 'ready')
    },
    {
      id: 'progress',
      title: '进行中',
      tasks: tasks.filter((task) => task.status === 'in_progress')
    },
    {
      id: 'review',
      title: '待审查',
      tasks: tasks.filter((task) => task.status === 'in_review')
    },
    {
      id: 'blocked',
      title: '阻塞·卡点',
      tasks: tasks.filter(
        (task) => task.status === 'blocked' || task.status === 'failed' || task.status === 'cancelled'
      )
    },
    {
      id: 'done',
      title: '已完成',
      tasks: tasks.filter((task) => task.status === 'completed')
    }
  ];

  const gateKindOptions: readonly PickOption<'approval' | 'clarification' | 'review' | 'escalation'>[] = [
    { value: 'approval', label: '审批门禁 (approval)' },
    { value: 'clarification', label: '澄清门禁 (clarification)' },
    { value: 'review', label: '审查门禁 (review)' },
    { value: 'escalation', label: '升级门禁 (escalation)' }
  ];

  const seatOptions: readonly PickOption<string>[] = seats.map((seat) => ({
    value: seat.seatId,
    label: `${seat.name} (${seat.seatId})${seat.permissions?.mode === 'read-only' ? ' · 只读' : ''}`
  }));

  return (
    <>
      <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        <aside className="panel-shelf">
          <div className="shelf-head">
            <div className="shelf-title-row">
              <h1>任务空间</h1>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => setNewSpaceOpen(true)}
              >
                <Plus size={13} aria-hidden="true" />
                新建任务空间
              </button>
            </div>
            <SearchBox
              value={query}
              onChange={setQuery}
              placeholder="搜索任务空间 / 项目目录"
              ariaLabel="搜索任务空间"
            />
          </div>
          <div className="shelf-list">
            {loadingSpaces ? (
              <Spinner label="读取任务空间…" />
            ) : filteredSpaces.length === 0 ? (
              <EmptyState
                title="暂无任务空间"
                hint="点击「新建任务空间」，绑定项目 Git 目录并配置席位池。"
              />
            ) : (
              filteredSpaces.map((space) => (
                <div
                  key={space.spaceId}
                  className={`shelf-item ${selectedSpaceId === space.spaceId ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className="shelf-item-main shelf-item-button"
                    onClick={() => selectSpace(space)}
                  >
                    <span className="shelf-item-title">
                      <span>{space.title}</span>
                      {space.running ? <span className="badge-dot ok" /> : null}
                    </span>
                    <span className="small muted mono truncate">
                      {shortPath(space.projectPath, 34)}
                    </span>
                    <span className="shelf-item-meta">
                      <span className="chip">进行中 {space.inProgress}</span>
                      <span className="chip">待审查 {space.inReview}</span>
                      {space.openGates > 0 ? (
                        <span className="chip warn">待拍板 {space.openGates}</span>
                      ) : null}
                    </span>
                  </button>
                  <div className="shelf-item-actions">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="删除任务空间"
                      title="删除任务空间"
                      onClick={() => void deleteSpace(space)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        <section className="panel-detail">
          {!selectedSpaceId || !snapshot ? (
            <>
              <div className="detail-head">
                <div className="detail-title-row">
                  <div className="detail-title-block">
                    <div className="row wrap">
                      <button
                        type="button"
                        className="btn ghost sm mobile-back"
                        onClick={() => setMobileDetailOpen(false)}
                      >
                        ‹ 返回
                      </button>
                      <Columns3 size={18} aria-hidden="true" />
                      <h2>多智能体项目任务空间</h2>
                    </div>
                    <div className="detail-subtitle">
                      <span>席位池 · 任务 DAG · Git Worktree 隔离派发 · 人工 DecisionGate</span>
                    </div>
                  </div>
                  <div className="detail-actions">
                    <button type="button" className="btn primary" onClick={() => setNewSpaceOpen(true)}>
                      <Plus size={14} aria-hidden="true" />
                      新建任务空间
                    </button>
                  </div>
                </div>
              </div>
              <div className="detail-body">
                {snapshotLoading || loadingSpaces ? (
                  <Spinner label="加载任务空间…" />
                ) : (
                  <EmptyState
                    title="选择或新建任务空间"
                    hint="任务空间绑定一个项目 Git 目录，支持多席位并行、Worktree 隔离与只读审查闭环。"
                    action={
                      <button type="button" className="btn primary" onClick={() => setNewSpaceOpen(true)}>
                        新建任务空间
                      </button>
                    }
                  />
                )}
              </div>
            </>
          ) : (
            <>
              <div className="task-top-bar">
                <div className="detail-title-row">
                  <div className="detail-title-block grow">
                    <div className="row wrap">
                      <button
                        type="button"
                        className="btn ghost sm mobile-back"
                        onClick={() => setMobileDetailOpen(false)}
                      >
                        ‹ 返回
                      </button>
                      <h2>{snapshot.space.title}</h2>
                      <span
                        className={`chip ${
                          snapshot.convergence === 'all_done'
                            ? 'ok'
                            : snapshot.convergence === 'blocked'
                              ? 'bad'
                              : 'accent'
                        }`}
                      >
                        收敛：{convergenceLabel(snapshot.convergence)}
                      </span>
                      <span className={`chip ${running ? 'ok' : 'warn'}`}>
                        {running ? '调度运行中' : '调度已暂停'}
                      </span>
                    </div>
                    <div className="detail-subtitle">
                      <span className="mono" title={snapshot.space.projectPath}>
                        {shortPath(snapshot.space.projectPath, 50)}
                      </span>
                      <span className="truncate">目标：{snapshot.runState.objective}</span>
                      {latestEvent ? <span className="chip">事件：{latestEvent}</span> : null}
                    </div>
                  </div>
                  <div className="detail-actions">
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() =>
                        void patchSpace(snapshot.spaceId, running ? { stop: true } : { start: true })
                      }
                    >
                      {running ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                      {running ? '暂停调度' : '启动调度'}
                    </button>
                    <button type="button" className="btn ghost" onClick={() => void loadSnapshot(snapshot.spaceId)}>
                      <RefreshCw size={14} aria-hidden="true" />
                      刷新看板
                    </button>
                    <button type="button" className="btn primary" onClick={openTaskModal}>
                      <Plus size={14} aria-hidden="true" />
                      新建任务
                    </button>
                    <button type="button" className="btn subtle" onClick={openAddSeat}>
                      <UserPlus size={14} aria-hidden="true" />
                      添加席位
                    </button>
                    <button type="button" className="btn subtle" onClick={openBlackboard}>
                      方案黑板
                    </button>
                  </div>
                </div>
              </div>

              <div className="detail-body">
                {snapshotLoading ? <Spinner label="刷新看板快照…" /> : null}

                {pendingGates.length > 0 ? (
                  <div className="gate-banner" aria-label="待你拍板的人工决策门禁">
                    <div className="section-title">待你拍板（{pendingGates.length}）</div>
                    {pendingGates.map((gate) => (
                      <GateDecisionCard
                        key={gate.gateId}
                        gate={gate}
                        busy={gateBusyId === gate.gateId}
                        onResolve={(gateId, status, resolution, chosenOption) =>
                          void resolveGate(gateId, status, resolution, chosenOption)
                        }
                      />
                    ))}
                  </div>
                ) : null}

                <div className="card">
                  <div className="row between wrap">
                    <div className="card-title">席位池（{seats.length}）</div>
                    <button type="button" className="btn subtle sm" onClick={openAddSeat}>
                      <UserPlus size={13} aria-hidden="true" />
                      添加席位
                    </button>
                  </div>
                  {seats.length === 0 ? (
                    <EmptyState title="暂无席位" hint="添加角色席位后即可派发任务与审查。" />
                  ) : (
                    <div className="seat-strip">
                      {seats.map((seat) => {
                        const readOnly =
                          seat.permissions?.mode === 'read-only' ||
                          seat.profile?.permissions?.mode === 'read-only' ||
                          seat.profileId === 'reviewer';
                        return (
                          <div
                            className={`seat-chip ${seat.onHold ? 'on-hold' : ''}`}
                            key={seat.seatId}
                          >
                            <Avatar
                              avatar={seat.avatar ?? seat.profile?.avatar ?? undefined}
                              name={seat.name}
                              size={30}
                            />
                            <div className="col" style={{ gap: 2 }}>
                              <div className="row wrap">
                                <strong>{seat.name}</strong>
                                {seat.onHold ? <span className="chip warn">已暂停</span> : null}
                                {readOnly ? (
                                  <span className="chip ok">
                                    <ShieldCheck size={11} aria-hidden="true" />
                                    只读
                                  </span>
                                ) : null}
                              </div>
                              <div className="row wrap">
                                <RuntimeBadge runtimeId={seat.runtimeId} model={seat.model} />
                                <span className="small muted">
                                  {seat.roleTitle ?? seat.profile?.name ?? seat.profileId ?? seat.seatId}
                                </span>
                              </div>
                            </div>
                            <div className="row">
                              <button
                                type="button"
                                className="btn ghost sm"
                                onClick={() => openEditSeat(seat)}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="btn ghost sm"
                                onClick={() => void toggleSeatHold(seat)}
                              >
                                {seat.onHold ? '恢复' : '暂停'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="lane-grid">
                  {taskLanes.map((lane) => (
                    <div className="lane" key={lane.id}>
                      <div className="lane-head">
                        <span>{lane.title}</span>
                        <span className="lane-count">{lane.tasks.length}</span>
                      </div>
                      {lane.tasks.length === 0 ? (
                        <div className="small muted" style={{ padding: '6px 4px' }}>
                          暂无任务
                        </div>
                      ) : (
                        lane.tasks.map((task) => {
                          const assignee = seatById(task.assigneeSeatId);
                          const lease = leaseForTask(task);
                          const latestDispatch =
                            task.latestDispatch ??
                            (task.latestDispatchId
                              ? snapshot.dispatches.find(
                                  (entry) => entry.dispatchId === task.latestDispatchId
                                )
                              : undefined);
                          return (
                            <article className="task-card" key={task.taskId}>
                              <div className="row between top wrap">
                                <div className="task-card-title">{task.title}</div>
                                <span
                                  className={`chip ${
                                    task.status === 'completed'
                                      ? 'ok'
                                      : task.status === 'in_review'
                                        ? 'accent'
                                        : task.status === 'blocked' || task.status === 'failed'
                                          ? 'bad'
                                          : ''
                                  }`}
                                >
                                  {STATUS_LABELS[task.status]}
                                </span>
                              </div>
                              <div className="small muted task-spec">{task.spec}</div>
                              <div className="task-meta">
                                <span className="chip">rev {task.revision}</span>
                                {task.requiresReview ? <span className="chip">需要审查</span> : null}
                                {task.deps.map((dep) => (
                                  <span className="chip" key={dep}>
                                    依赖 {dep}
                                  </span>
                                ))}
                              </div>
                              {assignee ? (
                                <div className="row">
                                  <Avatar
                                    avatar={assignee.avatar ?? assignee.profile?.avatar ?? undefined}
                                    name={assignee.name}
                                    size={22}
                                  />
                                  <span className="small">{assignee.name}</span>
                                  <RuntimeBadge runtimeId={assignee.runtimeId} model={assignee.model} />
                                </div>
                              ) : null}
                              {lease || task.worktreeCwd ? (
                                <div className="row wrap">
                                  <GitBranch size={13} aria-hidden="true" />
                                  <span className="chip">
                                    {lease?.branchName ?? lease?.isolation ?? 'worktree'}
                                  </span>
                                  {task.worktreeCwd || lease?.cwd ? (
                                    <span className="small muted mono truncate">
                                      {shortPath(task.worktreeCwd ?? lease?.cwd ?? '', 28)}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                              {latestDispatch ? (
                                <div className="small muted">
                                  最近派发：{latestDispatch.status} · 第 {latestDispatch.attemptNumber} 次
                                  {latestDispatch.summary ? ` · ${latestDispatch.summary}` : ''}
                                </div>
                              ) : null}
                              {task.summary ? (
                                <div className="small muted">摘要：{task.summary}</div>
                              ) : null}
                              <div className="task-actions">
                                <button
                                  type="button"
                                  className="btn primary sm"
                                  onClick={() => openDispatch(task)}
                                >
                                  <Play size={12} aria-hidden="true" />
                                  派发执行
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost sm"
                                  onClick={() => void openDiff(task)}
                                >
                                  <GitCompareArrows size={12} aria-hidden="true" />
                                  查看 Worktree Diff
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost sm"
                                  onClick={() => openReviewDispatch(task)}
                                >
                                  <ShieldCheck size={12} aria-hidden="true" />
                                  派发只读审查
                                </button>
                                {task.status === 'in_review' ? (
                                  <>
                                    <button
                                      type="button"
                                      className="btn primary sm"
                                      onClick={() =>
                                        void patchTask(
                                          task.taskId,
                                          { action: 'accept_review', summary: '验收通过' },
                                          '已验收通过任务'
                                        )
                                      }
                                    >
                                      验收通过
                                    </button>
                                    <button
                                      type="button"
                                      className="btn danger sm"
                                      onClick={() =>
                                        void patchTask(
                                          task.taskId,
                                          { action: 'reject_review', summary: '打回修改' },
                                          '已打回任务'
                                        )
                                      }
                                    >
                                      打回修改
                                    </button>
                                  </>
                                ) : null}
                                {task.status === 'completed' ? (
                                  <button
                                    type="button"
                                    className="btn ghost sm"
                                    onClick={() =>
                                      void patchTask(task.taskId, { action: 'reopen' }, '任务已重新打开')
                                    }
                                  >
                                    重新打开
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="btn ghost sm"
                                  onClick={() => openGateModal(task.taskId)}
                                >
                                  发起人工门禁
                                </button>
                              </div>
                            </article>
                          );
                        })
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      <Modal
        open={newSpaceOpen}
        title="新建任务空间"
        onClose={() => setNewSpaceOpen(false)}
        width={660}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setNewSpaceOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={creatingSpace}
              onClick={() => void createSpace()}
            >
              {creatingSpace ? '创建中…' : '创建任务空间'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <div className="field">
            <label htmlFor="space-title">空间标题 title</label>
            <input
              id="space-title"
              className="input"
              value={newTitle}
              placeholder="例如 净室重构冲刺"
              onChange={(event) => setNewTitle(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="space-path">项目 Git 目录 projectPath</label>
            <input
              id="space-path"
              className="input mono"
              value={newProjectPath}
              placeholder="/path/to/git/repo"
              onChange={(event) => setNewProjectPath(event.target.value)}
            />
          </div>
          <div className="field span-2">
            <label htmlFor="space-objective">总目标 objective</label>
            <textarea
              id="space-objective"
              className="textarea"
              value={newObjective}
              placeholder="可选，默认复用空间标题"
              onChange={(event) => setNewObjective(event.target.value)}
            />
          </div>
          <div className="field span-2">
            <label>默认种子席位（按角色配置创建）</label>
            <div className="col">
              {seatChoices.map((choice) => (
                <div className="row between wrap" key={choice.key}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={choice.checked}
                      onChange={(event) =>
                        setSeatChoices((previous) =>
                          previous.map((entry) =>
                            entry.key === choice.key
                              ? { ...entry, checked: event.target.checked }
                              : entry
                          )
                        )
                      }
                    />
                    <span>{choice.label}</span>
                  </label>
                  <div style={{ width: 190, maxWidth: '100%' }}>
                    <Pick
                      ariaLabel={`${choice.label} 运行时`}
                      value={choice.key === 'reviewer' ? 'codex' : choice.runtimeId}
                      options={runtimeOptions}
                      disabled={!choice.checked || choice.key === 'reviewer'}
                      onChange={(value) =>
                        setSeatChoices((previous) =>
                          previous.map((entry) =>
                            entry.key === choice.key ? { ...entry, runtimeId: value } : entry
                          )
                        )
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
            <span className="field-hint">
              只读审查席位默认绑定 codex（原生只读支持）；antigravity 不作为只读席位运行时。
            </span>
          </div>
        </div>
      </Modal>

      <Modal
        open={taskModalOpen}
        title="新建任务"
        onClose={() => setTaskModalOpen(false)}
        width={620}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setTaskModalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={taskSaving}
              onClick={() => void createTask()}
            >
              {taskSaving ? '创建中…' : '创建任务'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <div className="field span-2">
            <label htmlFor="task-title">任务标题 title</label>
            <input
              id="task-title"
              className="input"
              value={taskTitle}
              placeholder="例如 实现隔离 Worktree 任务派发"
              onChange={(event) => setTaskTitle(event.target.value)}
            />
          </div>
          <div className="field span-2">
            <label htmlFor="task-spec">详细规格与边界 spec</label>
            <textarea
              id="task-spec"
              className="textarea"
              value={taskSpec}
              placeholder="清晰说明验收标准、文件边界与测试要求"
              onChange={(event) => setTaskSpec(event.target.value)}
            />
          </div>
          <div className="field span-2">
            <label>前置依赖任务 deps</label>
            <div className="checkbox-list">
              {tasks.length === 0 ? (
                <span className="field-hint">当前空间暂无任务。</span>
              ) : (
                tasks.map((task) => (
                  <label className="checkbox-row" key={task.taskId}>
                    <input
                      type="checkbox"
                      checked={taskDeps.includes(task.taskId)}
                      onChange={() =>
                        setTaskDeps((previous) =>
                          previous.includes(task.taskId)
                            ? previous.filter((entry) => entry !== task.taskId)
                            : [...previous, task.taskId]
                        )
                      }
                    />
                    <span>{task.title}</span>
                  </label>
                ))
              )}
            </div>
          </div>
          <div className="field">
            <label>指派席位 assigneeSeatId</label>
            <Pick
              ariaLabel="指派席位"
              value={taskAssignee}
              options={[{ value: '', label: '暂不指派' }, ...seatOptions]}
              onChange={setTaskAssignee}
            />
          </div>
          <div className="field">
            <label>独立审查</label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={taskRequiresReview}
                onChange={(event) => setTaskRequiresReview(event.target.checked)}
              />
              <span>要求独立代码审查 requiresReview</span>
            </label>
          </div>
        </div>
      </Modal>

      <Modal
        open={seatModalOpen}
        title={seatEditingId ? '编辑席位' : '添加席位'}
        onClose={() => setSeatModalOpen(false)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setSeatModalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={seatSaving}
              onClick={() => void saveSeat()}
            >
              {seatSaving ? '保存中…' : '保存席位'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          {!seatEditingId ? (
            <div className="field span-2">
              <label>智能体角色 profileId</label>
              <Pick
                ariaLabel="席位角色"
                value={seatProfileId}
                options={profileOptions}
                onChange={(value) => {
                  setSeatProfileId(value);
                  const profile = profiles.find((entry) => entry.id === value);
                  if (profile) {
                    setSeatName(profile.name);
                    setSeatRoleTitle(profile.name);
                    if (profile.permissions?.mode === 'read-only' || value === 'reviewer') {
                      setSeatRuntimeId('codex');
                    }
                  }
                }}
              />
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="seat-name">席位名称</label>
            <input
              id="seat-name"
              className="input"
              value={seatName}
              placeholder="留空使用角色名称"
              onChange={(event) => setSeatName(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="seat-role-title">角色称谓</label>
            <input
              id="seat-role-title"
              className="input"
              value={seatRoleTitle}
              placeholder="例如 全栈开发"
              onChange={(event) => setSeatRoleTitle(event.target.value)}
            />
          </div>
          <div className="field">
            <label>运行时 runtimeId</label>
            <Pick
              ariaLabel="席位运行时"
              value={seatRuntimeId}
              options={runtimeOptions}
              onChange={setSeatRuntimeId}
            />
          </div>
          <div className="field">
            <label htmlFor="seat-model">模型 model</label>
            <input
              id="seat-model"
              className="input mono"
              value={seatModel}
              placeholder="可选，antigravity 默认 gemini-4-neon"
              onChange={(event) => setSeatModel(event.target.value)}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={dispatchTaskId !== null}
        title="派发任务执行"
        onClose={() => setDispatchTaskId(null)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setDispatchTaskId(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={dispatchBusy}
              onClick={() => void submitDispatch()}
            >
              {dispatchBusy ? '派发中…' : '确认派发'}
            </button>
          </>
        }
      >
        <div className="form-grid single">
          <div className="field">
            <label>执行席位 seatId</label>
            <Pick
              ariaLabel="执行席位"
              value={dispatchSeatId}
              options={seatOptions}
              onChange={setDispatchSeatId}
              placeholder="选择席位"
            />
          </div>
          <div className="field">
            <label>隔离方式 isolation</label>
            <Pick
              ariaLabel="隔离方式"
              value={dispatchIsolation}
              options={[
                { value: 'worktree', label: 'Git Worktree 隔离分支（默认）' },
                { value: 'shared', label: '共享项目目录' }
              ]}
              onChange={(value) => setDispatchIsolation(value as 'worktree' | 'shared')}
            />
          </div>
          <div className="field">
            <label htmlFor="dispatch-branch">分支名 branchName（可选）</label>
            <input
              id="dispatch-branch"
              className="input mono"
              value={dispatchBranch}
              placeholder="例如 feature/task-123"
              onChange={(event) => setDispatchBranch(event.target.value)}
            />
          </div>
          {dispatchError ? <div className="error-text">{dispatchError}</div> : null}
          <span className="field-hint">
            Worktree 隔离由 L3 自动创建独立 Git 分支并锁定排他写租约；建不出时 fail-closed 报错。
          </span>
        </div>
      </Modal>

      <Modal
        open={reviewTaskId !== null}
        title="派发只读代码审查"
        onClose={() => setReviewTaskId(null)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setReviewTaskId(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={reviewBusy}
              onClick={() => void submitReviewDispatch()}
            >
              {reviewBusy ? '派发中…' : '派发审查'}
            </button>
          </>
        }
      >
        <div className="form-grid single">
          <div className="field">
            <label>只读审查席位</label>
            <Pick
              ariaLabel="只读审查席位"
              value={reviewSeatId}
              options={seatOptions}
              onChange={setReviewSeatId}
              placeholder="选择审查席位"
            />
          </div>
          <div className="field">
            <label htmlFor="review-instructions">审查说明 instructions</label>
            <textarea
              id="review-instructions"
              className="textarea"
              value={reviewInstructions}
              placeholder="可选：说明重点检查的边界与测试"
              onChange={(event) => setReviewInstructions(event.target.value)}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={diffTaskId !== null}
        title="Worktree Diff"
        onClose={() => setDiffTaskId(null)}
        width={760}
        footer={
          <button type="button" className="btn ghost" onClick={() => setDiffTaskId(null)}>
            关闭
          </button>
        }
      >
        {diffLoading ? <Spinner label="读取隔离 Worktree Diff…" /> : null}
        {diffError ? <div className="compat-banner bad">{diffError}</div> : null}
        {diffData ? <TaskPatchView diff={diffData} /> : null}
        {!diffLoading && !diffError && !diffData ? (
          <EmptyState title="暂无 Diff" hint="任务尚未产生隔离 Worktree 变更。" />
        ) : null}
      </Modal>

      <Modal
        open={gateModalOpen}
        title="发起人工决策门禁"
        onClose={() => setGateModalOpen(false)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setGateModalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={gateCreating}
              onClick={() => void createGate()}
            >
              {gateCreating ? '发起中…' : '发起门禁'}
            </button>
          </>
        }
      >
        <div className="form-grid single">
          <div className="field">
            <label>门禁类型 kind</label>
            <Pick
              ariaLabel="门禁类型"
              value={gateKind}
              options={gateKindOptions}
              onChange={(value) => setGateKind(value)}
            />
          </div>
          <div className="field">
            <label htmlFor="gate-question">门禁问题 question</label>
            <textarea
              id="gate-question"
              className="textarea"
              value={gateQuestion}
              placeholder="需要人类拍板的问题"
              onChange={(event) => setGateQuestion(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="gate-options">可选项 options（逗号或换行分隔）</label>
            <input
              id="gate-options"
              className="input"
              value={gateOptions}
              onChange={(event) => setGateOptions(event.target.value)}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={blackboardOpen}
        title="方案黑板"
        onClose={() => setBlackboardOpen(false)}
        width={720}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setBlackboardOpen(false)}>
              关闭
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={blackboardBusy}
              onClick={() => void saveBlackboard()}
            >
              <Save size={14} aria-hidden="true" />
              {blackboardBusy ? '保存中…' : '写入黑板'}
            </button>
          </>
        }
      >
        <div className="col">
          <div className="section-title">现有共享方案条目</div>
          {(snapshot?.blackboard ?? []).length === 0 ? (
            <EmptyState title="黑板为空" hint="写入共享键值方案，供所有席位与人类查看。" />
          ) : (
            (snapshot?.blackboard ?? []).map((entry: BlackboardEntry) => (
              <div className="card soft" key={entry.key}>
                <div className="row between wrap">
                  <strong className="mono">{entry.key}</strong>
                  <div className="row">
                    <span className="chip">rev {entry.revision}</span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        setBlackboardKey(entry.key);
                        setBlackboardValue(JSON.stringify(entry.value, null, 2));
                        setBlackboardExpectedRevision(entry.revision);
                      }}
                    >
                      编辑
                    </button>
                  </div>
                </div>
                <pre className="diff-view" style={{ maxHeight: 160 }}>
                  {JSON.stringify(entry.value, null, 2)}
                </pre>
              </div>
            ))
          )}
        </div>
        <div className="form-grid single">
          <div className="field">
            <label htmlFor="blackboard-key">方案 key</label>
            <input
              id="blackboard-key"
              className="input mono"
              value={blackboardKey}
              placeholder="例如 architecture-plan"
              onChange={(event) => setBlackboardKey(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="blackboard-value">方案 value（JSON）</label>
            <textarea
              id="blackboard-value"
              className="textarea mono"
              value={blackboardValue}
              onChange={(event) => setBlackboardValue(event.target.value)}
            />
          </div>
        </div>
      </Modal>
    </>
  );
}

export default TaskSpacePanel;
