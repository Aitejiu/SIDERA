import * as React from 'react';
import { Users } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import type { AgentProfile, SkillAssignResponse } from '../../shared/types';
import { Modal, notice } from '../../shared/ui';

export interface SkillBatchAssignModalProps {
  readonly open: boolean;
  readonly slugs: readonly string[];
  readonly profiles: readonly AgentProfile[];
  readonly onClose: () => void;
  readonly onAssigned: () => void;
}

export function SkillBatchAssignModal(props: SkillBatchAssignModalProps): React.ReactElement {
  const [selected, setSelected] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (props.open) setSelected([]);
  }, [props.open]);

  const toggle = (id: string): void => {
    setSelected((previous) =>
      previous.includes(id) ? previous.filter((entry) => entry !== id) : [...previous, id]
    );
  };

  const submit = async (): Promise<void> => {
    if (props.slugs.length === 0 || selected.length === 0) {
      notice('请选择要分配的技能与目标智能体', 'warn');
      return;
    }
    setBusy(true);
    try {
      const response = await apiRequest<SkillAssignResponse>(
        'POST',
        '/api/skills/assign',
        { slugs: [...props.slugs], profileIds: selected, mode: 'add' }
      );
      const assigned = Array.isArray(response?.assigned) ? response.assigned : [];
      notice(
        `已将 ${props.slugs.length} 个技能分配给 ${assigned.length || selected.length} 个智能体`,
        'ok'
      );
      props.onAssigned();
      props.onClose();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      title={`批量分配技能 · ${props.slugs.length}`}
      onClose={props.onClose}
      width={560}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={selected.length === 0 || busy}
            onClick={() => void submit()}
          >
            {busy ? '分配中…' : `确认分配 (${selected.length})`}
          </button>
        </>
      }
    >
      <div className="row wrap">
        {props.slugs.map((slug) => (
          <span className="chip mono" key={slug}>
            {slug}
          </span>
        ))}
      </div>
      <div className="card soft">
        <div className="card-title">
          <Users size={14} aria-hidden="true" />
          目标智能体角色
        </div>
        {props.profiles.length === 0 ? (
          <span className="small muted">暂无角色可选。</span>
        ) : (
          <div className="checkbox-list">
            {props.profiles.map((profile) => (
              <label className="checkbox-row" key={profile.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(profile.id)}
                  onChange={() => toggle(profile.id)}
                />
                <span>
                  {profile.name}（{profile.id}）
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
