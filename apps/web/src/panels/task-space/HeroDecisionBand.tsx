import * as React from 'react';
import { Check, GitMerge, MessageSquare, RotateCcw, X } from 'lucide-react';
import { apiFetch, errorMessage } from '../../shared/api';
import type {
  DemandDecisionItem,
  TaskSpaceDiffResponse
} from '../../shared/types';
import { MarkdownView, notice } from '../../shared/ui';
import { DiffLines } from './DiffLines';

export interface HeroDecisionBandProps {
  readonly spaceId: string;
  readonly decisions: readonly DemandDecisionItem[];
  readonly busyKey: string | null;
  readonly onResolvePlan: (
    demandId: string,
    approved: boolean,
    proposalIds: readonly string[],
    note?: string
  ) => void;
  readonly onResolveMerge: (
    demandId: string,
    subtopicId: string | null,
    decision: 'merge' | 'archive' | 'rework',
    feedback?: string
  ) => void;
  readonly onReplyAsk: (demandId: string, askId: string, reply: string) => void;
  readonly onOpenChat: (chatId: string) => void;
}

function decisionBusyKey(decision: DemandDecisionItem): string {
  return `${decision.kind}:${decision.demandId}:${decision.subtopicId ?? decision.askId ?? ''}`;
}

function PlanDecisionCard(props: {
  readonly decision: DemandDecisionItem;
  readonly busy: boolean;
  readonly onResolvePlan: HeroDecisionBandProps['onResolvePlan'];
}): React.ReactElement {
  const { decision } = props;
  const pendingProposals = React.useMemo(
    () =>
      (decision.proposedRoles ?? []).filter(
        (proposal) => proposal.status === 'pending' || proposal.status === undefined
      ),
    [decision.proposedRoles]
  );
  const proposalKey = pendingProposals.map((proposal) => proposal.proposalId).join(',');
  const [selectedIds, setSelectedIds] = React.useState<readonly string[]>(() =>
    pendingProposals.map((proposal) => proposal.proposalId)
  );
  const [note, setNote] = React.useState('');

  React.useEffect(() => {
    setSelectedIds(pendingProposals.map((proposal) => proposal.proposalId));
  }, [proposalKey]);

  const toggleProposal = (proposalId: string): void => {
    setSelectedIds((previous) =>
      previous.includes(proposalId)
        ? previous.filter((entry) => entry !== proposalId)
        : [...previous, proposalId]
    );
  };

  return (
    <article
      className="tsv2-decision-card plan"
      data-decision-kind="awaiting_plan"
      data-demand-id={decision.demandId}
    >
      <div className="tsv2-decision-head">
        <div className="row wrap">
          <span className="tsv2-chip warn">待你批准方案</span>
          <strong>{decision.title}</strong>
        </div>
        <span className="small muted mono">{decision.demandId}</span>
      </div>
      <div className="tsv2-plan-preview" aria-label="总管提交的实施安排">
        <MarkdownView
          content={decision.planMarkdown ?? decision.summary ?? '总管尚未提交详细实施安排。'}
        />
      </div>
      {pendingProposals.length > 0 ? (
        <div className="tsv2-proposal-box">
          <div className="small muted">常驻角色扩容提案（勾选后随方案一并入池）</div>
          <div className="tsv2-proposal-list">
            {pendingProposals.map((proposal) => (
              <label className="checkbox-row" key={proposal.proposalId}>
                <input
                  type="checkbox"
                  checked={selectedIds.includes(proposal.proposalId)}
                  onChange={() => toggleProposal(proposal.proposalId)}
                />
                <span>
                  <strong>{proposal.name}</strong>{' '}
                  <span className="mono small">({proposal.profileId})</span>{' '}
                  <span className="small muted">{proposal.description}</span>
                </span>
              </label>
            ))}
          </div>
        </div>
      ) : null}
      <textarea
        className="textarea"
        aria-label="方案退回说明"
        placeholder="退回调整说明（可选）"
        rows={2}
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      <div className="row wrap">
        <button
          type="button"
          className="btn primary"
          disabled={props.busy}
          onClick={() =>
            props.onResolvePlan(decision.demandId, true, selectedIds, note.trim() || undefined)
          }
        >
          <Check size={14} aria-hidden="true" />
          批准并推进
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={props.busy}
          onClick={() =>
            props.onResolvePlan(decision.demandId, false, [], note.trim() || undefined)
          }
        >
          <X size={14} aria-hidden="true" />
          退回调整
        </button>
      </div>
    </article>
  );
}

function MergeDecisionCard(props: {
  readonly spaceId: string;
  readonly decision: DemandDecisionItem;
  readonly busy: boolean;
  readonly onResolveMerge: HeroDecisionBandProps['onResolveMerge'];
}): React.ReactElement {
  const { decision } = props;
  const [diffData, setDiffData] = React.useState<TaskSpaceDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = React.useState(false);
  const [diffError, setDiffError] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState('');

  React.useEffect(() => {
    if (!decision.subtopicId) {
      setDiffData(null);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    void (async () => {
      try {
        const response = await apiFetch<TaskSpaceDiffResponse>(
          `/api/task-spaces/${encodeURIComponent(props.spaceId)}/subtopics/${encodeURIComponent(decision.subtopicId!)}/diff`
        );
        if (cancelled) return;
        if (
          !response ||
          !response.diffStat ||
          !Array.isArray(response.diffStat.changedFiles)
        ) {
          setDiffData(null);
          setDiffError('暂无可展示的 Diff 统计');
        } else {
          setDiffData(response);
        }
      } catch (error) {
        if (!cancelled) setDiffError(errorMessage(error));
      } finally {
        if (!cancelled) setDiffLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [decision.subtopicId, props.spaceId]);

  const changedFiles = diffData?.diffStat?.changedFiles ?? [];
  const patch = diffData?.patch ?? '';

  return (
    <article
      className="tsv2-decision-card merge"
      data-decision-kind="awaiting_merge"
      data-demand-id={decision.demandId}
      data-subtopic-id={decision.subtopicId ?? undefined}
    >
      <div className="tsv2-decision-head">
        <div className="row wrap">
          <span className="tsv2-chip warn">待你审批合入</span>
          <strong>{decision.title}</strong>
          {decision.branch ? (
            <span className="tsv2-chip branch">🌿 {decision.branch}</span>
          ) : null}
        </div>
        <span className="small muted">
          {decision.baseBranch ? `合入目标 ${decision.baseBranch}` : ''}
        </span>
      </div>
      {decision.summary ? <div className="small muted">{decision.summary}</div> : null}
      <div className="tsv2-inline-diff">
        {diffLoading ? <span className="small muted">读取分支 Diff…</span> : null}
        {diffError ? <span className="small muted">{diffError}</span> : null}
        {diffData ? (
          <>
            <div className="row wrap">
              <span className="tsv2-chip">
                base {diffData.baseCommit ? diffData.baseCommit.slice(0, 8) : '—'} → head{' '}
                {diffData.headCommit ? diffData.headCommit.slice(0, 8) : '—'}
              </span>
              <span className="tsv2-chip ok">+{diffData.diffStat.totalAdditions}</span>
              <span className="tsv2-chip bad">-{diffData.diffStat.totalDeletions}</span>
              <span className="tsv2-chip">{changedFiles.length} 个文件变更</span>
              {diffData.patchTruncated ? (
                <span className="tsv2-chip warn">Patch 已截断</span>
              ) : null}
            </div>
            {changedFiles.length > 0 ? (
              <div className="tsv2-diff-files">
                {changedFiles.map((file) => (
                  <div className="row between wrap tsv2-diff-file-row" key={file.path}>
                    <span className="mono small truncate">{file.path}</span>
                    <div className="row">
                      <span className="tsv2-chip">{file.status}</span>
                      <span className="tsv2-chip ok">+{file.additions}</span>
                      <span className="tsv2-chip bad">-{file.deletions}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <span className="small muted">分支暂无已记录的文件差异。</span>
            )}
            {patch.trim().length > 0 ? <DiffLines patch={patch} /> : null}
          </>
        ) : null}
      </div>
      <textarea
        className="textarea"
        aria-label="合入退回意见"
        placeholder="退回返工意见（可选）"
        rows={2}
        value={feedback}
        onChange={(event) => setFeedback(event.target.value)}
      />
      <div className="row wrap">
        <button
          type="button"
          className="btn primary"
          disabled={props.busy}
          onClick={() =>
            props.onResolveMerge(
              decision.demandId,
              decision.subtopicId ?? null,
              'merge',
              feedback.trim() || undefined
            )
          }
        >
          <GitMerge size={14} aria-hidden="true" />
          批准合入本地主干
        </button>
        <button
          type="button"
          className="btn subtle"
          disabled={props.busy}
          onClick={() =>
            props.onResolveMerge(
              decision.demandId,
              decision.subtopicId ?? null,
              'archive',
              feedback.trim() || undefined
            )
          }
        >
          仅归档分支不合入
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={props.busy}
          onClick={() =>
            props.onResolveMerge(
              decision.demandId,
              decision.subtopicId ?? null,
              'rework',
              feedback.trim() || undefined
            )
          }
        >
          <RotateCcw size={14} aria-hidden="true" />
          退回返工
        </button>
      </div>
    </article>
  );
}

function AskDecisionCard(props: {
  readonly decision: DemandDecisionItem;
  readonly busy: boolean;
  readonly onReplyAsk: HeroDecisionBandProps['onReplyAsk'];
  readonly onOpenChat: HeroDecisionBandProps['onOpenChat'];
}): React.ReactElement {
  const { decision } = props;
  const [reply, setReply] = React.useState('');
  const options = decision.options ?? [];
  return (
    <article
      className="tsv2-decision-card ask"
      data-decision-kind="worker_ask"
      data-demand-id={decision.demandId}
      data-ask-id={decision.askId ?? undefined}
    >
      <div className="tsv2-decision-head">
        <div className="row wrap">
          <span className="tsv2-chip accent">
            <MessageSquare size={13} aria-hidden="true" />
            子任务等待回复
          </span>
          <strong>{decision.title}</strong>
          {decision.profileId ? (
            <span className="tsv2-chip">{decision.profileId}</span>
          ) : null}
        </div>
        {decision.branch ? (
          <span className="small muted">🌿 {decision.branch}</span>
        ) : null}
      </div>
      <div className="tsv2-ask-question">{decision.question ?? decision.summary}</div>
      {options.length > 0 ? (
        <div className="gate-options" role="group" aria-label="子任务提问选项">
          {options.map((option) => (
            <button
              key={option}
              type="button"
              className={`chip chip-button ${reply === option ? 'active' : ''}`}
              aria-pressed={reply === option}
              onClick={() => setReply(option)}
            >
              {option}
            </button>
          ))}
        </div>
      ) : null}
      <textarea
        className="textarea"
        aria-label="回复子任务提问"
        placeholder="填写回复内容"
        rows={2}
        value={reply}
        onChange={(event) => setReply(event.target.value)}
      />
      <div className="row wrap">
        <button
          type="button"
          className="btn primary"
          disabled={props.busy || reply.trim().length === 0}
          onClick={() => {
            if (decision.askId) {
              props.onReplyAsk(decision.demandId, decision.askId, reply.trim());
            } else {
              notice('缺少提问 ID，请在任务空间中刷新后重试', 'warn');
            }
          }}
        >
          回复并继续
        </button>
        {decision.chatId ? (
          <button
            type="button"
            className="btn ghost"
            onClick={() => props.onOpenChat(decision.chatId!)}
          >
            前往该角色对话接管
          </button>
        ) : null}
      </div>
    </article>
  );
}

export function HeroDecisionBand(props: HeroDecisionBandProps): React.ReactElement | null {
  const decisions = props.decisions.filter(
    (decision) =>
      decision.kind === 'awaiting_plan' ||
      decision.kind === 'awaiting_merge' ||
      decision.kind === 'worker_ask'
  );
  if (decisions.length === 0) return null;
  return (
    <section className="tsv2-hero" aria-label="需要我决定">
      <div className="tsv2-hero-head">
        <h3>需要我决定 ({decisions.length})</h3>
        <span className="small muted">聚焦拍板项，处理后自动推进闭环</span>
      </div>
      <div className="tsv2-hero-list">
        {decisions.map((decision) => {
          const key = `${decision.kind}:${decision.demandId}:${decision.subtopicId ?? decision.askId ?? ''}`;
          const busy = props.busyKey === decisionBusyKey(decision);
          if (decision.kind === 'awaiting_plan') {
            return (
              <PlanDecisionCard
                key={key}
                decision={decision}
                busy={busy}
                onResolvePlan={props.onResolvePlan}
              />
            );
          }
          if (decision.kind === 'awaiting_merge') {
            return (
              <MergeDecisionCard
                key={key}
                spaceId={props.spaceId}
                decision={decision}
                busy={busy}
                onResolveMerge={props.onResolveMerge}
              />
            );
          }
          return (
            <AskDecisionCard
              key={key}
              decision={decision}
              busy={busy}
              onReplyAsk={props.onReplyAsk}
              onOpenChat={props.onOpenChat}
            />
          );
        })}
      </div>
    </section>
  );
}

export default HeroDecisionBand;
