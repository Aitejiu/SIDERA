import * as React from 'react';
import { GitCompareArrows } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  DecisionGate,
  TaskRecord,
  TaskSpaceDiffResponse,
  TaskSpaceSnapshot
} from '../../shared/types';
import { EmptyState, Modal, Spinner, notice } from '../../shared/ui';

export interface TaskSpaceLegacyViewProps {
  readonly snapshot: TaskSpaceSnapshot;
  readonly spaceId: string;
  readonly onReload: () => Promise<void> | void;
}

const LEGACY_STATUS_LABELS: Readonly<Record<TaskRecord['status'], string>> = {
  pending: '待推进',
  ready: '待推进',
  in_progress: '进行中',
  in_review: '待审查',
  completed: '已完成',
  failed: '失败',
  blocked: '阻塞',
  cancelled: '已取消'
};

function LegacyDiffView(props: { readonly diff: TaskSpaceDiffResponse }): React.ReactElement {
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

export function TaskSpaceLegacyView(props: TaskSpaceLegacyViewProps): React.ReactElement {
  const { snapshot, spaceId } = props;
  const [diffTaskId, setDiffTaskId] = React.useState<string | null>(null);
  const [diffData, setDiffData] = React.useState<TaskSpaceDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = React.useState(false);
  const [diffError, setDiffError] = React.useState<string | null>(null);
  const [gateBusyId, setGateBusyId] = React.useState<string | null>(null);

  const openDiff = async (taskId: string): Promise<void> => {
    setDiffTaskId(taskId);
    setDiffData(null);
    setDiffError(null);
    setDiffLoading(true);
    try {
      const response = await apiFetch<TaskSpaceDiffResponse>(
        `/api/task-spaces/${encodeURIComponent(spaceId)}/tasks/${encodeURIComponent(taskId)}/diff`
      );
      setDiffData(response);
    } catch (error) {
      setDiffError(errorMessage(error));
    } finally {
      setDiffLoading(false);
    }
  };

  const resolveGate = async (gate: DecisionGate, status: 'approved' | 'rejected'): Promise<void> => {
    setGateBusyId(gate.gateId);
    try {
      await apiRequest(
        'POST',
        `/api/task-spaces/${encodeURIComponent(spaceId)}/gates/${encodeURIComponent(gate.gateId)}/resolve`,
        {
          status,
          resolution: status === 'approved' ? '批准' : '驳回',
          resolvedBy: 'human'
        }
      );
      notice(status === 'approved' ? '已批准并唤醒相关席位' : '已驳回并退回处理', 'ok');
      await props.onReload();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setGateBusyId(null);
    }
  };

  const pendingGates = (snapshot.gates ?? []).filter((gate) => gate.status === 'pending');
  const tasks = snapshot.tasks ?? [];
  const lanes = [
    { id: 'backlog', title: '待推进', tasks: tasks.filter((task) => task.status === 'pending' || task.status === 'ready') },
    { id: 'progress', title: '进行中', tasks: tasks.filter((task) => task.status === 'in_progress') },
    { id: 'review', title: '待审查', tasks: tasks.filter((task) => task.status === 'in_review') },
    { id: 'blocked', title: '阻塞·卡点', tasks: tasks.filter((task) => task.status === 'blocked' || task.status === 'failed' || task.status === 'cancelled') },
    { id: 'done', title: '已完成', tasks: tasks.filter((task) => task.status === 'completed') }
  ];

  return (
    <div className="col tsv2-legacy-view">
      {pendingGates.length > 0 ? (
        <div className="gate-banner" aria-label="待你拍板的人工决策门禁">
          <div className="section-title">待你拍板（{pendingGates.length}）</div>
          {pendingGates.map((gate) => (
            <div className="gate-card" data-gate-id={gate.gateId} key={gate.gateId}>
              <div className="row between wrap">
                <div className="row wrap">
                  <span className="chip warn">人工门禁</span>
                  <strong>{gate.question}</strong>
                </div>
                <span className="small muted">
                  {gate.requestedBySeatId ? `发起席位：${gate.requestedBySeatId}` : ''}
                  {gate.taskId ? ` · 任务 ${gate.taskId}` : ''}
                </span>
              </div>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn primary"
                  disabled={gateBusyId === gate.gateId}
                  onClick={() => void resolveGate(gate, 'approved')}
                >
                  批准 (Approve)
                </button>
                <button
                  type="button"
                  className="btn danger"
                  disabled={gateBusyId === gate.gateId}
                  onClick={() => void resolveGate(gate, 'rejected')}
                >
                  驳回 (Reject)
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="lane-grid">
        {lanes.map((lane) => (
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
              lane.tasks.map((task) => (
                <article className="task-card" key={task.taskId}>
                  <div className="row between top wrap">
                    <div className="task-card-title">{task.title}</div>
                    <span className="chip">{LEGACY_STATUS_LABELS[task.status]}</span>
                  </div>
                  <div className="small muted task-spec">{task.spec}</div>
                  <div className="task-meta">
                    <span className="chip">rev {task.revision}</span>
                    {task.requiresReview ? <span className="chip">需要审查</span> : null}
                  </div>
                  <div className="task-actions">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => void openDiff(task.taskId)}
                    >
                      <GitCompareArrows size={12} aria-hidden="true" />
                      查看 Worktree Diff
                    </button>
                  </div>
                </article>
              ))
            )}
          </div>
        ))}
      </div>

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
        {diffData ? <LegacyDiffView diff={diffData} /> : null}
        {!diffLoading && !diffError && !diffData ? (
          <EmptyState title="暂无 Diff" hint="任务尚未产生隔离 Worktree 变更。" />
        ) : null}
      </Modal>
    </div>
  );
}

export default TaskSpaceLegacyView;
