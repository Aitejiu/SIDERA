import * as React from 'react';
import { Bot, Save, Trash2 } from 'lucide-react';
import { Avatar } from '../../shared/ui';

export interface RoleDetailHeaderProps {
  readonly avatar: string;
  readonly title: string;
  readonly saving: boolean;
  readonly onMobileBack: () => void;
  readonly onSave: () => void;
  readonly onDelete: () => void;
  readonly federationBar?: React.ReactNode;
}

export function RoleDetailHeader(props: RoleDetailHeaderProps): React.ReactElement {
  return (
    <div className="detail-head">
      <div className="detail-title-row">
        <div className="detail-title-block">
          <div className="row">
            <button
              type="button"
              className="btn ghost sm mobile-back"
              onClick={props.onMobileBack}
            >
              ‹ 返回
            </button>
            <Avatar avatar={props.avatar} name={props.title || '新角色'} size={36} />
            <h2>{props.title}</h2>
          </div>
          <div className="detail-subtitle">
            <Bot size={14} aria-hidden="true" />
            <span>单份角色配置在所有 CLI 运行时通用 · 支持协作模板、AI 无痕草稿与临时角色转正</span>
          </div>
        </div>
        <div className="detail-actions">
          {props.federationBar}
          <button
            type="button"
            className="btn primary"
            onClick={props.onSave}
            disabled={props.saving}
          >
            <Save size={14} aria-hidden="true" />
            {props.saving ? '保存中…' : '保存角色'}
          </button>
          <button type="button" className="btn danger" onClick={props.onDelete}>
            <Trash2 size={14} aria-hidden="true" />
            删除
          </button>
        </div>
      </div>
    </div>
  );
}
