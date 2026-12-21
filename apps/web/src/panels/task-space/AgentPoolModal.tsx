import * as React from 'react';
import { Check, X } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import type {
  AgentPoolProfile,
  RoleProposal,
  TaskSpaceSnapshot
} from '../../shared/types';
import { Modal, Pick, notice, type PickOption } from '../../shared/ui';

export interface AgentPoolModalProps {
  readonly open: boolean;
  readonly spaceId: string;
  readonly snapshot: TaskSpaceSnapshot;
  readonly profiles: readonly AgentPoolProfile[];
  readonly onClose: () => void;
  readonly onSaved: () => Promise<void> | void;
}

export function AgentPoolModal(props: AgentPoolModalProps): React.ReactElement {
  const pool = props.snapshot.agentPool;
  const availableProfiles = React.useMemo<readonly AgentPoolProfile[]>(
    () =>
      pool?.availableProfiles && pool.availableProfiles.length > 0
        ? pool.availableProfiles
        : props.profiles,
    [pool?.availableProfiles, props.profiles]
  );
  const [managerProfileId, setManagerProfileId] = React.useState(
    pool?.managerProfileId ?? 'manager'
  );
  const [mode, setMode] = React.useState<'all' | 'selected'>(pool?.mode ?? 'all');
  const [allowedProfileIds, setAllowedProfileIds] = React.useState<readonly string[]>(
    pool?.allowedProfileIds ?? []
  );
  const [saving, setSaving] = React.useState(false);
  const [resolvingId, setResolvingId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!props.open) return;
    const current = props.snapshot.agentPool;
    setManagerProfileId(current?.managerProfileId ?? 'manager');
    setMode(current?.mode ?? 'all');
    setAllowedProfileIds(current?.allowedProfileIds ?? []);
  }, [props.open, props.snapshot.agentPool]);

  const managerOptions: readonly PickOption<string>[] = availableProfiles.map((profile) => ({
    value: profile.id,
    label: `${profile.name} (${profile.id})${profile.studioAuthority === true ? ' · 总管候选' : ''}`
  }));
  const modeOptions: readonly PickOption<'all' | 'selected'>[] = [
    { value: 'all', label: '全部角色池（允许池内任意角色参与）' },
    { value: 'selected', label: '仅允许所选角色 (selected)' }
  ];
  const pendingProposals: readonly RoleProposal[] =
    pool?.proposedRoles ??
    (props.snapshot.proposals ?? []).filter((proposal) => proposal.status === 'pending');

  const toggleProfile = (id: string): void => {
    setAllowedProfileIds((previous) =>
      previous.includes(id)
        ? previous.filter((entry) => entry !== id)
        : [...previous, id]
    );
  };

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      await apiRequest(
        'PATCH',
        `/api/task-spaces/${encodeURIComponent(props.spaceId)}/agent-pool`,
        { managerProfileId, mode, allowedProfileIds }
      );
      await props.onSaved();
      props.onClose();
      notice('智能体池与总管配置已更新', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const resolveProposal = async (
    proposalId: string,
    decision: 'approved' | 'rejected'
  ): Promise<void> => {
    setResolvingId(proposalId);
    try {
      await apiRequest(
        'POST',
        `/api/task-spaces/${encodeURIComponent(props.spaceId)}/proposed-roles/${encodeURIComponent(proposalId)}/resolve`,
        { status: decision }
      );
      await props.onSaved();
      notice(decision === 'approved' ? '已批准提案并入池' : '已拒绝角色提案', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <Modal
      open={props.open}
      title="智能体池与总管"
      onClose={props.onClose}
      width={720}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => void save()}
          >
            <Check size={14} aria-hidden="true" />
            {saving ? '保存中…' : '保存智能体池'}
          </button>
        </>
      }
    >
      <div className="col">
        <div className="form-grid">
          <div className="field">
            <label>项目总管角色 managerProfileId</label>
            <Pick<string>
              ariaLabel="项目总管角色"
              value={managerProfileId}
              options={managerOptions}
              onChange={setManagerProfileId}
            />
          </div>
          <div className="field">
            <label>参与范围 mode</label>
            <Pick<'all' | 'selected'>
              ariaLabel="参与范围"
              value={mode}
              options={modeOptions}
              onChange={setMode}
            />
          </div>
        </div>
        <div className="field">
          <label>允许参与角色范围（策略 A 受控智能体池）</label>
          <div className="tsv2-pool-grid">
            {availableProfiles.map((profile) => {
              const checked = mode === 'all' || allowedProfileIds.includes(profile.id);
              return (
                <label className="checkbox-row tsv2-pool-check" key={profile.id}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={mode === 'all'}
                    onChange={() => toggleProfile(profile.id)}
                  />
                  <span>
                    <strong>{profile.name}</strong>{' '}
                    <span className="mono small">({profile.id})</span>
                    {profile.ephemeral ? (
                      <span className="tsv2-chip warn">
                        临时角色 · {profile.ephemeral.demandTitle}
                      </span>
                    ) : null}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
        <div className="compat-banner">
          临时补位角色仅在所属需求生命周期内可用，需求完结或归档后自动折叠归档，不污染常驻智能体池。
        </div>
        <div className="card soft">
          <div className="card-title">待处理常驻角色提案（{pendingProposals.length}）</div>
          {pendingProposals.length === 0 ? (
            <span className="small muted">暂无待处理角色提案。</span>
          ) : (
            <div className="col">
              {pendingProposals.map((proposal) => (
                <div className="row between wrap tsv2-proposal-row" key={proposal.proposalId}>
                  <div className="col">
                    <strong>
                      {proposal.name}{' '}
                      <span className="mono small">({proposal.profileId})</span>
                    </strong>
                    <span className="small muted">{proposal.description}</span>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn primary sm"
                      disabled={resolvingId === proposal.proposalId}
                      onClick={() => void resolveProposal(proposal.proposalId, 'approved')}
                    >
                      <Check size={12} aria-hidden="true" />
                      批准入池
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={resolvingId === proposal.proposalId}
                      onClick={() => void resolveProposal(proposal.proposalId, 'rejected')}
                    >
                      <X size={12} aria-hidden="true" />
                      拒绝提案
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default AgentPoolModal;
