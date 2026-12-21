import * as React from 'react';
import { Check } from 'lucide-react';
import { Avatar } from '../../shared/ui';
import { PIXEL_AVATAR_OPTIONS, type ProfileDraft } from './roleTemplates';

export interface RoleBasicsCardProps {
  readonly draft: ProfileDraft;
  readonly isNew: boolean;
  readonly avatars: readonly string[];
  readonly onChange: (patch: Partial<ProfileDraft>) => void;
}

export function RoleBasicsCard(props: RoleBasicsCardProps): React.ReactElement {
  const avatarKeys =
    props.avatars.length > 0 ? props.avatars : PIXEL_AVATAR_OPTIONS.map((option) => option.key);
  return (
    <>
      <div className="card">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="role-id">角色 ID</label>
            <input
              id="role-id"
              className="input mono"
              value={props.draft.id}
              disabled={!props.isNew}
              placeholder="例如 custom-reviewer"
              onChange={(event) => props.onChange({ id: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="role-name">名称</label>
            <input
              id="role-name"
              className="input"
              value={props.draft.name}
              placeholder="例如 全栈开发"
              onChange={(event) => props.onChange({ name: event.target.value })}
            />
          </div>
          <div className="field span-2">
            <label htmlFor="role-description">简介</label>
            <input
              id="role-description"
              className="input"
              value={props.draft.description}
              placeholder="说明此角色的职责边界"
              onChange={(event) => props.onChange({ description: event.target.value })}
            />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title">像素角色头像（12 枚）</div>
        <div className="avatar-grid" role="group" aria-label="选择像素角色头像">
          {avatarKeys.map((avatarKey) => {
            const known = PIXEL_AVATAR_OPTIONS.find((option) => option.key === avatarKey);
            const shortKey = avatarKey.replace(/^pixel:/, '');
            return (
              <button
                key={avatarKey}
                type="button"
                className={`avatar-choice ${props.draft.avatar === avatarKey ? 'active' : ''}`}
                aria-pressed={props.draft.avatar === avatarKey}
                onClick={() => props.onChange({ avatar: avatarKey })}
              >
                <Avatar avatar={avatarKey} name={known?.label ?? shortKey} size={44} />
                <span>{known?.label ?? shortKey}</span>
                {props.draft.avatar === avatarKey ? <Check size={13} aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
