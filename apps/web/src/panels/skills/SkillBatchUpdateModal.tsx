import * as React from 'react';
import { ArrowUpCircle } from 'lucide-react';
import type { SkillUpdateItem } from '../../shared/types';
import { Modal } from '../../shared/ui';
import { channelLabel } from './skillHelpers';

export interface SkillBatchUpdateModalProps {
  readonly open: boolean;
  readonly slugs: readonly string[];
  readonly items: Readonly<Record<string, SkillUpdateItem>>;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

export function SkillBatchUpdateModal(props: SkillBatchUpdateModalProps): React.ReactElement {
  return (
    <Modal
      open={props.open}
      title="确认批量更新技能（版本变更对比）"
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
            disabled={props.slugs.length === 0 || props.busy}
            onClick={props.onConfirm}
          >
            <ArrowUpCircle size={14} aria-hidden="true" />
            {props.busy ? '提交中…' : `确认更新 (${props.slugs.length})`}
          </button>
        </>
      }
    >
      <div className="skill-batch-compare">
        {props.slugs.map((slug) => {
          const item = props.items[slug];
          return (
            <div className="card soft skill-batch-row" key={slug}>
              <div className="row between wrap">
                <strong className="mono">{slug}</strong>
                <span className="chip">{channelLabel(item?.channel)}</span>
              </div>
              <span className="small muted mono">
                {item
                  ? `版本 ${item.installedVersion} → ${item.latestVersion}`
                  : '将刷新并拉取最新版本'}
              </span>
              {item ? <span className="small muted">来源：{item.sourceLabel}</span> : null}
            </div>
          );
        })}
      </div>
      <span className="field-hint">
        更新成功后会保留所有角色已挂载的 skillSlugs 关联，任务进度与回执持久化在后台回执列表。
      </span>
    </Modal>
  );
}
