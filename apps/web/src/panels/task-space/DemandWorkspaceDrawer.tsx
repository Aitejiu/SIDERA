import * as React from 'react';
import { ArrowLeft, GitBranch, RotateCcw, Save, ShieldAlert } from 'lucide-react';
import { shortPath } from '../../shared/format';
import type {
  AgentPoolProfile,
  PeerSessionInfo,
  TaskSpaceDemand,
  TaskSpaceSubtopic
} from '../../shared/types';
import {
  Avatar,
  EmptyState,
  Pick,
  type PickOption
} from '../../shared/ui';
import {
  DEMAND_STATUS_LABELS,
  SUBTOPIC_STATUS_LABELS,
  deriveSubtopicsForDemand,
  statusChipClass
} from './helpers';

export interface DemandWorkspaceDrawerProps {
  readonly spaceId: string;
  readonly demand: TaskSpaceDemand;
  readonly subtopics?: readonly TaskSpaceSubtopic[];
  readonly profiles: readonly AgentPoolProfile[];
  readonly busyKey: string | null;
  readonly onBack: () => void;
  readonly onSaveDemand: (
    demandId: string,
    patch: { readonly title: string; readonly briefMarkdown: string }
  ) => void;
  readonly onOpenChat: (chatId: string) => void;
  readonly onRecall: (subtopicId: string, profileId: string, prompt?: string) => void;
}

function peersOfSubtopic(subtopic: TaskSpaceSubtopic): readonly PeerSessionInfo[] {
  if (Array.isArray(subtopic.peers) && subtopic.peers.length > 0) return subtopic.peers;
  if (subtopic.sessions) return Object.values(subtopic.sessions);
  return [];
}

function PeerCapsules(props: {
  readonly spaceId: string;
  readonly subtopic: TaskSpaceSubtopic;
  readonly peers: readonly PeerSessionInfo[];
  readonly profilesById: ReadonlyMap<string, AgentPoolProfile>;
  readonly busyKey: string | null;
  readonly onOpenChat: (chatId: string) => void;
  readonly onRecall: (subtopicId: string, profileId: string, prompt?: string) => void;
}): React.ReactElement {
  const { subtopic, peers } = props;
  const completedPeers = peers.filter(
    (peer) => peer.status === 'completed' || peer.status === 'failed'
  );
  const recallable =
    subtopic.status === 'merged' ||
    subtopic.status === 'archived' ||
    subtopic.status === 'done' ||
    subtopic.worktreeRemoved === true;
  const recallProfileIds = React.useMemo(() => {
    const ids = subtopic.participants ?? peers.map((peer) => peer.profileId);
    return [...new Set(ids)];
  }, [subtopic.participants, peers]);
  const recallKey = recallProfileIds.join(',');
  const [recallProfileId, setRecallProfileId] = React.useState<string>(
    () => recallProfileIds[0] ?? ''
  );
  const [recallPrompt, setRecallPrompt] = React.useState('');

  React.useEffect(() => {
    if (recallProfileIds.length === 0) {
      setRecallProfileId('');
      return;
    }
    if (!recallProfileIds.includes(recallProfileId)) {
      setRecallProfileId(recallProfileIds[0]!);
    }
  }, [recallKey]);

  const recallOptions: readonly PickOption<string>[] = recallProfileIds.map((profileId) => {
    const profile = props.profilesById.get(profileId);
    return {
      value: profileId,
      label: `${profile?.name ?? profileId} (${profileId})`
    };
  });
  const recalling = props.busyKey === `recall:${subtopic.subtopicId}:${recallProfileId}`;

  return (
    <div className="tsv2-subtopic-body">
      <div className="tsv2-subtopic-head">
        <div className="row wrap">
          <strong className="tsv2-branch-name">
            <GitBranch size={14} aria-hidden="true" />🌿 {subtopic.branch}
          </strong>
          <span className={statusChipClass(subtopic.status)}>
            {SUBTOPIC_STATUS_LABELS[subtopic.status] ?? subtopic.status}
          </span>
          {subtopic.worktreeRemoved ? (
            <span className="tsv2-chip muted">Worktree 已回收</span>
          ) : null}
        </div>
        <span className="small muted mono truncate" title={subtopic.worktreePath}>
          {shortPath(subtopic.worktreePath, 44)}
        </span>
      </div>
      {subtopic.description ? (
        <div className="small muted tsv2-subtopic-desc">{subtopic.description}</div>
      ) : null}

      <div className="tsv2-peer-strip" aria-label={`${subtopic.branch} 同侪角色会话`}>
        {peers.length === 0 ? (
          <span className="small muted">尚未派发角色会话</span>
        ) : (
          peers.map((peer) => {
            const profile = props.profilesById.get(peer.profileId);
            return (
              <button
                key={peer.profileId}
                type="button"
                className="tsv2-peer-capsule"
                title={`打开 ${profile?.name ?? peer.profileId} 的对话`}
                onClick={() => props.onOpenChat(peer.chatId)}
              >
                <Avatar
                  avatar={profile?.avatar ?? undefined}
                  name={profile?.name ?? peer.profileId}
                  size={20}
                />
                <span>{profile?.name ?? peer.profileId}</span>
                <span className="small muted mono">{peer.profileId}</span>
                {peer.readOnly ? <span className="tsv2-chip ok">只读</span> : null}
                <span className={statusChipClass(peer.status)}>{peer.status}</span>
              </button>
            );
          })
        )}
      </div>

      {completedPeers.length > 0 ? (
        <details className="tsv2-done-steps">
          <summary>✓ 已完成步骤 ({completedPeers.length})</summary>
          <div className="col tsv2-done-step-list">
            {completedPeers.map((peer) => (
              <div className="row between wrap small" key={peer.profileId}>
                <span>
                  ✓ {peer.profileId}
                  {peer.readOnly ? ' · 只读审查' : ''} · {peer.status}
                </span>
                {peer.summary ? (
                  <span className="muted truncate tsv2-step-summary">{peer.summary}</span>
                ) : null}
              </div>
            ))}
          </div>
        </details>
      ) : null}

      {recallable && recallProfileIds.length > 0 ? (
        <div className="tsv2-recall-bar">
          <div className="tsv2-recall-controls">
            <Pick<string>
              ariaLabel="选择捞回角色"
              value={recallProfileId}
              options={recallOptions}
              disabled={recalling}
              onChange={setRecallProfileId}
            />
            <input
              className="input tsv2-recall-input"
              aria-label="捞回返工指令（可选）"
              placeholder="可选：补充返工要求"
              value={recallPrompt}
              onChange={(event) => setRecallPrompt(event.target.value)}
            />
            <button
              type="button"
              className="btn primary sm"
              disabled={recalling || recallProfileId.length === 0}
              onClick={() =>
                props.onRecall(
                  subtopic.subtopicId,
                  recallProfileId,
                  recallPrompt.trim() || undefined
                )
              }
            >
              <RotateCcw size={13} aria-hidden="true" />
              {recalling ? '恢复中…' : '捞回返工'}
            </button>
          </div>
          <span className="small muted">
            自动重新检出原分支 Worktree，并唤醒该角色的原 L2 会话账本。
          </span>
        </div>
      ) : (
        <span className="small muted">
          点击同侪角色胶囊可直接切到「对话 Tab」旁观或接管真实会话。
        </span>
      )}
    </div>
  );
}

export function DemandWorkspaceDrawer(
  props: DemandWorkspaceDrawerProps
): React.ReactElement {
  const { demand } = props;
  const subtopics = React.useMemo(
    () => deriveSubtopicsForDemand(demand, props.subtopics),
    [demand, props.subtopics]
  );
  const profilesById = React.useMemo(() => {
    const map = new Map<string, AgentPoolProfile>();
    for (const profile of props.profiles) map.set(profile.id, profile);
    return map;
  }, [props.profiles]);
  const [title, setTitle] = React.useState(demand.title);
  const [briefMarkdown, setBriefMarkdown] = React.useState(demand.briefMarkdown);
  const readOnly = demand.status === 'archived';
  const saving = props.busyKey === `save-demand:${demand.demandId}`;

  React.useEffect(() => {
    setTitle(demand.title);
    setBriefMarkdown(demand.briefMarkdown);
  }, [demand.demandId, demand.title, demand.briefMarkdown, demand.updatedAt]);

  const participants = demand.participants ?? [];
  const nextStep = demand.nextStepSummary ?? '下一步：项目总管 · 拆解并派发子话题';

  return (
    <section
      className={`tsv2-demand-drawer ${readOnly ? 'readonly' : ''}`}
      aria-label={`需求工作台 ${demand.title}`}
      data-demand-id={demand.demandId}
    >
      <div className="tsv2-drawer-head">
        <button type="button" className="btn ghost sm" onClick={props.onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回需求列表
        </button>
        <div className="row wrap">
          <span className={statusChipClass(demand.status)}>
            {DEMAND_STATUS_LABELS[demand.status] ?? demand.status}
          </span>
          <span className="small muted mono">{demand.demandId}</span>
          {demand.parentDemandId ? (
            <span className="tsv2-chip">子任务 · 父需求 {demand.parentDemandId}</span>
          ) : null}
        </div>
      </div>

      {readOnly ? (
        <div className="tsv2-readonly-banner" role="status">
          <ShieldAlert size={14} aria-hidden="true" />
          历史归档需求只读保护：简报与标题已锁定，避免误触；仍可按需选择原角色捞回返工。
        </div>
      ) : null}

      <div className="tsv2-drawer-summary">
        <div className="tsv2-next-step large">
          <span>{nextStep}</span>
        </div>
        <div className="tsv2-drawer-participants">
          {participants.length > 0 ? (
            <span className="tsv2-avatar-stack">
              {participants.map((profileId) => {
                const profile = profilesById.get(profileId);
                return (
                  <span
                    className="tsv2-avatar-slot"
                    key={profileId}
                    title={profile?.name ?? profileId}
                  >
                    <Avatar
                      avatar={profile?.avatar ?? undefined}
                      name={profile?.name ?? profileId}
                      size={26}
                    />
                  </span>
                );
              })}
            </span>
          ) : null}
          {(demand.ephemeralProfileIds ?? []).length > 0 ? (
            <span className="tsv2-chip warn">
              临时角色 {demand.ephemeralProfileIds?.length} 个
            </span>
          ) : null}
        </div>
      </div>

      <div className="card tsv2-brief-card">
        <div className="card-title">需求简报 briefMarkdown</div>
        <div className="form-grid single">
          <div className="field">
            <label htmlFor={`demand-title-${demand.demandId}`}>需求标题</label>
            <input
              id={`demand-title-${demand.demandId}`}
              className="input"
              aria-label="需求标题"
              value={title}
              disabled={readOnly || saving}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={`demand-brief-${demand.demandId}`}>需求简报 Markdown</label>
            <textarea
              id={`demand-brief-${demand.demandId}`}
              className="textarea mono tsv2-brief-textarea"
              aria-label="需求简报 Markdown"
              rows={7}
              value={briefMarkdown}
              disabled={readOnly || saving}
              onChange={(event) => setBriefMarkdown(event.target.value)}
            />
          </div>
        </div>
        <div className="row between wrap">
          <span className="small muted">
            {readOnly ? '历史归档需求不可编辑' : '保存后同步给项目总管与所有子话题角色。'}
          </span>
          <button
            type="button"
            className="btn primary sm"
            disabled={readOnly || saving || title.trim().length === 0}
            onClick={() =>
              props.onSaveDemand(demand.demandId, {
                title: title.trim(),
                briefMarkdown
              })
            }
          >
            <Save size={13} aria-hidden="true" />
            {saving ? '保存中…' : '保存需求'}
          </button>
        </div>
      </div>

      <div className="tsv2-subtopics-section">
        <div className="section-title">
          子话题分支（{subtopics.length}）· 1 子话题 = 1 分支 feat/&lt;slug&gt;
        </div>
        {subtopics.length === 0 ? (
          <EmptyState
            title="尚无子话题分支"
            hint="项目总管会通过 sidera worktree ensure 为每个子话题创建独立隔离 Worktree。"
          />
        ) : (
          <div className="tsv2-subtopic-list">
            {subtopics.map((subtopic) => (
              <article
                className="tsv2-subtopic-card"
                key={subtopic.subtopicId}
                data-subtopic-id={subtopic.subtopicId}
              >
                <PeerCapsules
                  spaceId={props.spaceId}
                  subtopic={subtopic}
                  peers={peersOfSubtopic(subtopic)}
                  profilesById={profilesById}
                  busyKey={props.busyKey}
                  onOpenChat={props.onOpenChat}
                  onRecall={props.onRecall}
                />
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

export default DemandWorkspaceDrawer;
