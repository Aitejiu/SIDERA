import * as React from 'react';
import type {
  AgentProfile,
  ProfileValidation,
  RoleAiDraft,
  RolePresetTemplate
} from '../../shared/types';
import { EmptyState, Tabs, type PickOption } from '../../shared/ui';
import { RoleAiDraftCard } from './RoleAiDraftCard';
import { RoleBasicsCard } from './RoleBasicsCard';
import { RoleMountCard, type RoleMountSkillOption } from './RoleMountCard';
import { RolePromptCard } from './RolePromptCard';
import { RoleRecentSidebar } from './RoleRecentSidebar';
import { RoleRuntimeCard } from './RoleRuntimeCard';
import {
  type ProfileDraft
} from './roleTemplates';

export interface RoleEditorPaneProps {
  readonly draft: ProfileDraft;
  readonly isNew: boolean;
  readonly creationMode: 'quick' | 'ai';
  readonly presets: readonly RolePresetTemplate[];
  readonly avatars: readonly string[];
  readonly runtimeOptions: readonly PickOption<string>[];
  readonly activeValidation: ProfileValidation | null;
  readonly compatFallbackNote: string | null;
  readonly skills: readonly RoleMountSkillOption[];
  readonly mcps: readonly { readonly name: string; readonly transport: string }[];
  readonly selectedRole: AgentProfile | null;
  readonly loading: boolean;
  readonly onCreationModeChange: (mode: 'quick' | 'ai') => void;
  readonly onDraftChange: (patch: Partial<ProfileDraft>) => void;
  readonly onApplyPreset: (preset: RolePresetTemplate) => void;
  readonly onApplyAiDraft: (draft: RoleAiDraft) => void;
  readonly onSkillsRefresh: () => Promise<void>;
  readonly onOpenChat: (chatId: string) => void;
  readonly onStartChat: (roleId: string) => void;
}

export function RoleEditorPane(props: RoleEditorPaneProps): React.ReactElement {
  const { draft } = props;
  return (
    <div className="detail-body role-detail-body">
      <div className="role-editor-main">
        {props.isNew ? (
          <Tabs
            ariaLabel="新建智能体创建方式"
            active={props.creationMode}
            onChange={(next) => props.onCreationModeChange(next as 'quick' | 'ai')}
            tabs={[
              { id: 'quick', label: '快速创建' },
              { id: 'ai', label: 'AI 帮我创建' }
            ]}
          />
        ) : null}

        {props.isNew && props.creationMode === 'ai' ? (
          <RoleAiDraftCard draft={draft} onDraftApplied={props.onApplyAiDraft} />
        ) : (
          <>
            {props.isNew ? (
              <div className="role-preset-bar" role="group" aria-label="六大协作职能模板">
                <span className="small muted">6 大协作职能模板：</span>
                {props.presets.slice(0, 6).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="btn ghost sm role-preset-capsule"
                    title={preset.description}
                    onClick={() => props.onApplyPreset(preset)}
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
            ) : null}

            <RoleBasicsCard
              draft={draft}
              isNew={props.isNew}
              avatars={props.avatars}
              onChange={props.onDraftChange}
            />
            <RoleRuntimeCard
              draft={draft}
              runtimeOptions={props.runtimeOptions}
              compatibilityRuntime={draft.preferredRuntimeId}
              activeValidation={props.activeValidation}
              fallbackNote={props.compatFallbackNote}
              onChange={props.onDraftChange}
            />
            <RolePromptCard
              appendSystemPrompt={draft.appendSystemPrompt}
              systemPrompt={draft.systemPrompt}
              onAppendChange={(value) => props.onDraftChange({ appendSystemPrompt: value })}
              onSystemChange={(value) => props.onDraftChange({ systemPrompt: value })}
            />
            <RoleMountCard
              draft={draft}
              skills={props.skills}
              mcps={props.mcps}
              onSkillSlugsChange={(slugs) => props.onDraftChange({ skillSlugs: slugs })}
              onMcpNamesChange={(names) => props.onDraftChange({ mcpServerNames: names })}
              onSkillsRefresh={props.onSkillsRefresh}
            />
          </>
        )}
        {!props.isNew && !props.selectedRole && !props.loading ? (
          <EmptyState title="暂无角色" hint="点击左侧「新建角色」创建第一个智能体。" />
        ) : null}
      </div>

      <RoleRecentSidebar
        role={props.isNew ? null : props.selectedRole}
        skillLabels={new Map(props.skills.map((skill) => [skill.slug, skill.name]))}
        draftSkillSlugs={draft.skillSlugs}
        draftMcpNames={draft.mcpServerNames}
        onOpenChat={props.onOpenChat}
        onStartChat={props.onStartChat}
      />
    </div>
  );
}
