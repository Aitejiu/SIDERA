import * as React from 'react';
import { Eye, Pencil, Users } from 'lucide-react';
import type { AgentProfile, SkillEntry } from '../../shared/types';
import { MarkdownView, Tabs } from '../../shared/ui';
import { stripFrontmatter, type SkillFormFields } from './skillHelpers';

export interface SkillEditorProps {
  readonly skillMeta: SkillEntry | null;
  readonly isNew: boolean;
  readonly slugInput: string;
  readonly onSlugChange: (value: string) => void;
  readonly content: string;
  readonly onContentChange: (value: string) => void;
  readonly formFields: SkillFormFields;
  readonly onNameChange: (value: string) => void;
  readonly onDescriptionChange: (value: string) => void;
  readonly editorTab: 'edit' | 'preview';
  readonly onEditorTabChange: (tab: 'edit' | 'preview') => void;
  readonly profiles: readonly AgentProfile[];
  readonly selectedProfileIds: readonly string[];
  readonly onToggleProfile: (profileId: string) => void;
}

export function SkillEditor(props: SkillEditorProps): React.ReactElement {
  return (
    <>
      <div className="card">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="skill-slug">技能 slug</label>
            <input
              id="skill-slug"
              className="input mono"
              value={props.slugInput}
              disabled={!props.isNew}
              placeholder="留空则由 frontmatter name 推导"
              onChange={(event) => props.onSlugChange(event.target.value)}
            />
          </div>
          <div className="field">
            <label>物理来源目录</label>
            <input
              className="input mono"
              value={props.skillMeta?.sourceDir ?? '—'}
              readOnly
            />
          </div>
          <div className="field">
            <label htmlFor="skill-name">技能名称</label>
            <input
              id="skill-name"
              className="input"
              value={props.formFields.name}
              placeholder="frontmatter name，例如 code-review"
              onChange={(event) => props.onNameChange(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="skill-description">技能描述</label>
            <input
              id="skill-description"
              className="input"
              value={props.formFields.description}
              placeholder="frontmatter description，说明用途与触发时机"
              onChange={(event) => props.onDescriptionChange(event.target.value)}
            />
          </div>
          <div className="small muted span-2">
            表单字段会自动同步写入合规 SKILL.md YAML frontmatter；也可直接在下方编辑完整 Markdown。
          </div>
        </div>
      </div>

      <div className="card skill-assign-card">
        <div className="card-title">
          <Users size={14} aria-hidden="true" />
          一步勾选分配给智能体
        </div>
        {props.profiles.length === 0 ? (
          <span className="small muted">暂无可用智能体角色，可先到「智能体」面板创建角色。</span>
        ) : (
          <div className="checkbox-list skill-assign-list">
            {props.profiles.map((profile) => (
              <label className="checkbox-row" key={profile.id}>
                <input
                  type="checkbox"
                  checked={props.selectedProfileIds.includes(profile.id)}
                  onChange={() => props.onToggleProfile(profile.id)}
                />
                <span>
                  {profile.name}（{profile.id}）
                </span>
              </label>
            ))}
          </div>
        )}
        <span className="field-hint">
          保存或导入时会把这些技能 slug 直接写入所选角色的 skillSlugs，无需二次手工挂载。
        </span>
      </div>

      <Tabs
        ariaLabel="技能编辑模式"
        active={props.editorTab}
        onChange={(next) => props.onEditorTabChange(next as 'edit' | 'preview')}
        tabs={[
          { id: 'edit', label: '编辑 SKILL.md', icon: <Pencil size={13} aria-hidden="true" /> },
          { id: 'preview', label: 'Markdown 预览', icon: <Eye size={13} aria-hidden="true" /> }
        ]}
      />
      {props.editorTab === 'edit' ? (
        <div className="field">
          <label htmlFor="skill-content">SKILL.md 内容</label>
          <textarea
            id="skill-content"
            className="textarea skill-textarea"
            aria-label="SKILL.md 内容"
            value={props.content}
            onChange={(event) => props.onContentChange(event.target.value)}
          />
        </div>
      ) : (
        <div className="card" data-testid="skill-markdown-preview">
          <MarkdownView content={stripFrontmatter(props.content)} />
        </div>
      )}
    </>
  );
}
