import * as React from 'react';
import { apiRequest, errorMessage } from '../../shared/api';
import type { AutonomyMode, TaskSpaceSnapshot } from '../../shared/types';
import { Modal, Pick, notice, type PickOption } from '../../shared/ui';
import { AUTONOMY_OPTIONS } from './helpers';

const AUTONOMY_PICK_OPTIONS: readonly PickOption<AutonomyMode>[] = AUTONOMY_OPTIONS.map(
  (option) => ({ value: option.value, label: option.label, description: option.description })
);

export interface NewSpaceModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (snapshot: TaskSpaceSnapshot) => Promise<void> | void;
}

export function NewSpaceModal(props: NewSpaceModalProps): React.ReactElement {
  const [title, setTitle] = React.useState('');
  const [projectPath, setProjectPath] = React.useState('');
  const [objective, setObjective] = React.useState('');
  const [autonomyMode, setAutonomyMode] = React.useState<AutonomyMode>('plan_then_merge_gate');
  const [saving, setSaving] = React.useState(false);

  const submit = async (): Promise<void> => {
    if (title.trim().length === 0) {
      notice('请填写任务空间标题', 'warn');
      return;
    }
    if (projectPath.trim().length === 0) {
      notice('请填写项目 Git 目录 projectPath', 'warn');
      return;
    }
    setSaving(true);
    try {
      const response = await apiRequest<TaskSpaceSnapshot>('POST', '/api/task-spaces', {
        title: title.trim(),
        projectPath: projectPath.trim(),
        ...(objective.trim().length > 0 ? { objective: objective.trim() } : {}),
        autonomyMode
      });
      await props.onCreated(response);
      setTitle('');
      setProjectPath('');
      setObjective('');
      props.onClose();
      notice('任务空间已创建', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={props.open}
      title="新建任务空间"
      onClose={props.onClose}
      width={640}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => void submit()}
          >
            {saving ? '创建中…' : '创建任务空间'}
          </button>
        </>
      }
    >
      <div className="form-grid single">
        <div className="field">
          <label htmlFor="tsv2-space-title">空间标题 title</label>
          <input
            id="tsv2-space-title"
            className="input"
            value={title}
            placeholder="例如 支付平台重构"
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="tsv2-space-path">项目 Git 目录 projectPath</label>
          <input
            id="tsv2-space-path"
            className="input mono"
            value={projectPath}
            placeholder="/path/to/git/repo"
            onChange={(event) => setProjectPath(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="tsv2-space-objective">总目标 objective</label>
          <textarea
            id="tsv2-space-objective"
            className="textarea"
            value={objective}
            placeholder="可选，默认复用空间标题"
            onChange={(event) => setObjective(event.target.value)}
          />
        </div>
        <div className="field">
          <label>默认放权模式</label>
          <Pick<AutonomyMode>
            ariaLabel="默认放权模式"
            value={autonomyMode}
            options={AUTONOMY_PICK_OPTIONS}
            onChange={setAutonomyMode}
          />
        </div>
      </div>
    </Modal>
  );
}

export default NewSpaceModal;
