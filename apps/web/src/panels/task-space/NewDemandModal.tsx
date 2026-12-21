import * as React from 'react';
import { Plus } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import type {
  DemandDestination,
  TaskSpaceDemand
} from '../../shared/types';
import { Modal, Pick, notice, type PickOption } from '../../shared/ui';

export interface NewDemandModalProps {
  readonly open: boolean;
  readonly spaceId: string;
  readonly activeDemands: readonly TaskSpaceDemand[];
  readonly onClose: () => void;
  readonly onCreated: () => Promise<void> | void;
}

const DESTINATION_OPTIONS: readonly {
  readonly value: DemandDestination;
  readonly label: string;
  readonly hint: string;
}[] = [
  {
    value: 'manager',
    label: '立项并交给 Manager 推进',
    hint: '创建 Demand 并自动投递结构化立项指令给项目总管会话'
  },
  {
    value: 'memo',
    label: '记入待整理备忘',
    hint: '零 Token 存入备忘池，随时可一键立项交给 Manager'
  },
  {
    value: 'subtask',
    label: '加为在途需求子任务',
    hint: '挂入指定活跃 Demand 并通知项目总管纳入推进'
  }
];

export function NewDemandModal(props: NewDemandModalProps): React.ReactElement {
  const [destination, setDestination] = React.useState<DemandDestination>('manager');
  const [title, setTitle] = React.useState('');
  const [goal, setGoal] = React.useState('');
  const [briefMarkdown, setBriefMarkdown] = React.useState('');
  const [parentDemandId, setParentDemandId] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!props.open) return;
    setDestination('manager');
    setTitle('');
    setGoal('');
    setBriefMarkdown('');
    setParentDemandId(props.activeDemands[0]?.demandId ?? '');
  }, [props.open]);

  const parentOptions: readonly PickOption<string>[] = props.activeDemands.map((demand) => ({
    value: demand.demandId,
    label: `${demand.title} (${demand.demandId})`
  }));

  const submit = async (): Promise<void> => {
    if (title.trim().length === 0) {
      notice('请填写需求标题', 'warn');
      return;
    }
    if (destination === 'subtask' && parentDemandId.trim().length === 0) {
      notice('请选择要挂入的活跃需求', 'warn');
      return;
    }
    setSaving(true);
    try {
      await apiRequest('POST', `/api/task-spaces/${encodeURIComponent(props.spaceId)}/demands`, {
        title: title.trim(),
        goal: goal.trim() || title.trim(),
        briefMarkdown,
        destination,
        ...(destination === 'subtask' ? { parentDemandId } : {})
      });
      await props.onCreated();
      props.onClose();
      notice(
        destination === 'memo'
          ? '已记入待整理备忘'
          : destination === 'subtask'
            ? '已加为在途需求子任务并通知 Manager'
            : '已立项并投递指令给 Manager',
        'ok'
      );
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={props.open}
      title="+ 新需求"
      onClose={props.onClose}
      width={680}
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
            <Plus size={14} aria-hidden="true" />
            {saving ? '创建中…' : '创建需求'}
          </button>
        </>
      }
    >
      <div className="col tsv2-new-demand-form">
        <div className="field">
          <label>三去向选择</label>
          <div className="tsv2-destination-grid" role="group" aria-label="新需求去向">
            {DESTINATION_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`tsv2-destination-card ${destination === option.value ? 'active' : ''}`}
                aria-pressed={destination === option.value}
                onClick={() => setDestination(option.value)}
              >
                <strong>{option.label}</strong>
                <span className="small muted">{option.hint}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <label htmlFor="tsv2-demand-new-title">需求标题</label>
          <input
            id="tsv2-demand-new-title"
            className="input"
            aria-label="新需求标题"
            value={title}
            placeholder="一句话说明要解决的问题或新增能力"
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="tsv2-demand-new-goal">目标 goal</label>
          <input
            id="tsv2-demand-new-goal"
            className="input"
            aria-label="新需求目标"
            value={goal}
            placeholder="可选，默认复用标题"
            onChange={(event) => setGoal(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="tsv2-demand-new-brief">需求简报 briefMarkdown</label>
          <textarea
            id="tsv2-demand-new-brief"
            className="textarea mono"
            aria-label="新需求简报"
            rows={5}
            value={briefMarkdown}
            placeholder="可选：补充验收标准、边界与背景"
            onChange={(event) => setBriefMarkdown(event.target.value)}
          />
        </div>
        {destination === 'subtask' ? (
          <div className="field">
            <label>挂入的活跃需求</label>
            {props.activeDemands.length > 0 ? (
              <Pick<string>
                ariaLabel="目标活跃需求"
                value={parentDemandId}
                options={parentOptions}
                onChange={setParentDemandId}
              />
            ) : (
              <span className="field-hint">
                当前没有可挂入的活跃需求，请先把需求立项交给 Manager。
              </span>
            )}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

export default NewDemandModal;
