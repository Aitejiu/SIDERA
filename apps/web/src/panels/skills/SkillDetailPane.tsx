import * as React from 'react';
import { Blocks, Save, Trash2 } from 'lucide-react';
import type {
  AgentProfile,
  SkillEntry,
  SkillUpdateItem,
  SkillUpdateJob
} from '../../shared/types';
import { EmptyState, Spinner } from '../../shared/ui';
import { SkillEditor } from './SkillEditor';
import { SkillJobsCard, SkillUpdatesBand } from './SkillUpdatesPanel';
import { sourceLabel, type SkillFormFields } from './skillHelpers';

export interface SkillDetailPaneProps {
  readonly skillMeta: SkillEntry | null;
  readonly isNew: boolean;
  readonly selectedSlug: string | null;
  readonly hasSelection: boolean;
  readonly saving: boolean;
  readonly checkingUpdates: boolean;
  readonly jobs: readonly SkillUpdateJob[];
  readonly selectedUpdateItem: SkillUpdateItem | null;
  readonly updateBusySlug: string | null;
  readonly slugInput: string;
  readonly content: string;
  readonly formFields: SkillFormFields;
  readonly editorTab: 'edit' | 'preview';
  readonly profiles: readonly AgentProfile[];
  readonly selectedProfileIds: readonly string[];
  readonly onMobileBack: () => void;
  readonly onSave: () => void;
  readonly onDelete: () => void;
  readonly onSingleUpdate: (slug: string) => void;
  readonly onSlugChange: (value: string) => void;
  readonly onContentChange: (value: string) => void;
  readonly onNameChange: (value: string) => void;
  readonly onDescriptionChange: (value: string) => void;
  readonly onEditorTabChange: (tab: 'edit' | 'preview') => void;
  readonly onToggleProfile: (profileId: string) => void;
  readonly federationBar?: React.ReactNode;
}

export function SkillDetailPane(props: SkillDetailPaneProps): React.ReactElement {
  return (
    <section className="panel-detail">
      <div className="detail-head">
        <div className="detail-title-row">
          <div className="detail-title-block">
            <div className="row wrap">
              <button
                type="button"
                className="btn ghost sm mobile-back"
                onClick={props.onMobileBack}
              >
                ‹ 返回
              </button>
              <Blocks size={18} aria-hidden="true" />
              <h2>
                {props.isNew ? '新建技能' : (props.skillMeta?.name ?? props.selectedSlug ?? '技能工作区')}
              </h2>
              {props.skillMeta && !props.isNew ? (
                <span className="chip">{sourceLabel(props.skillMeta.source)}</span>
              ) : null}
            </div>
            <div className="detail-subtitle">
              <span>
                单源物理技能仓 · 4 渠道更新中心（GitHub / Well-Known / 本机目录 / 工作台创建）
              </span>
            </div>
          </div>
          <div className="detail-actions">
            {props.federationBar}
            {props.hasSelection ? (
              <button type="button" className="btn danger" onClick={props.onDelete}>
                <Trash2 size={14} aria-hidden="true" />
                删除
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary"
              onClick={props.onSave}
              disabled={!props.hasSelection || props.saving}
            >
              <Save size={14} aria-hidden="true" />
              {props.saving ? '保存中…' : '保存技能'}
            </button>
          </div>
        </div>
      </div>

      <div className="detail-body">
        <SkillJobsCard jobs={props.jobs} />
        {!props.hasSelection ? (
          <EmptyState
            title="选择或新建技能"
            hint="从左侧选择已有技能查看/编辑 SKILL.md 与来源更新状态，或点击「新建技能」。"
          />
        ) : (
          <>
            <SkillUpdatesBand
              item={props.selectedUpdateItem}
              busy={props.updateBusySlug === props.selectedSlug}
              onSingleUpdate={props.onSingleUpdate}
            />
            {props.checkingUpdates ? <Spinner label="检查 4 渠道更新…" /> : null}
            <SkillEditor
              skillMeta={props.skillMeta}
              isNew={props.isNew}
              slugInput={props.slugInput}
              onSlugChange={props.onSlugChange}
              content={props.content}
              onContentChange={props.onContentChange}
              formFields={props.formFields}
              onNameChange={props.onNameChange}
              onDescriptionChange={props.onDescriptionChange}
              editorTab={props.editorTab}
              onEditorTabChange={props.onEditorTabChange}
              profiles={props.profiles}
              selectedProfileIds={props.selectedProfileIds}
              onToggleProfile={props.onToggleProfile}
            />
          </>
        )}
      </div>
    </section>
  );
}
