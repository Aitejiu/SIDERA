import * as React from 'react';
import { AlertTriangle, Check, ShieldCheck } from 'lucide-react';
import type { ProfileValidation } from '../../shared/types';
import { Pick, type PickOption } from '../../shared/ui';
import type { PermissionModeDraft, ProfileDraft } from './roleTemplates';

const PERMISSION_OPTIONS: readonly PickOption<PermissionModeDraft>[] = [
  { value: '', label: '默认（不显式覆盖）' },
  { value: 'full-access', label: '完全访问 (full-access)' },
  { value: 'read-only', label: '只读 (read-only)' },
  { value: 'inherit', label: '继承 (inherit)' }
];

export interface RoleRuntimeCardProps {
  readonly draft: ProfileDraft;
  readonly runtimeOptions: readonly PickOption<string>[];
  readonly compatibilityRuntime: string;
  readonly activeValidation: ProfileValidation | null;
  readonly fallbackNote: string | null;
  readonly onChange: (patch: Partial<ProfileDraft>) => void;
}

export function RoleRuntimeCard(props: RoleRuntimeCardProps): React.ReactElement {
  const { draft } = props;
  return (
    <div className="card">
      <div className="card-title">默认运行时与权限模式</div>
      <div className="form-grid">
        <div className="field">
          <label>默认运行时 preferredRuntimeId</label>
          <Pick
            ariaLabel="默认运行时"
            value={draft.preferredRuntimeId}
            options={props.runtimeOptions}
            onChange={(value) =>
              props.onChange({
                preferredRuntimeId: value,
                preferredModel:
                  value === 'antigravity' && !draft.preferredModel
                    ? 'gemini-4-neon'
                    : draft.preferredModel
              })
            }
          />
        </div>
        <div className="field">
          <label htmlFor="role-model">首选模型 preferredModel</label>
          <input
            id="role-model"
            className="input mono"
            value={draft.preferredModel}
            placeholder="留空使用运行时默认模型"
            onChange={(event) => props.onChange({ preferredModel: event.target.value })}
          />
        </div>
        <div className="field">
          <label>权限模式 permissions.mode</label>
          <Pick
            ariaLabel="权限模式"
            value={draft.permissionMode}
            options={PERMISSION_OPTIONS}
            onChange={(value) => props.onChange({ permissionMode: value })}
          />
        </div>
        <div className="field">
          <label>原厂自动记忆 nativeAutoMemory</label>
          <div className="checkbox-row">
            <input
              id="role-auto-memory"
              type="checkbox"
              checked={draft.nativeAutoMemory === 'off'}
              onChange={(event) =>
                props.onChange({ nativeAutoMemory: event.target.checked ? 'off' : 'inherit' })
              }
            />
            <label htmlFor="role-auto-memory">禁用原厂自动记忆（off）</label>
          </div>
        </div>
      </div>

      <div className="role-authority-box">
        <div className="checkbox-row">
          <input
            id="role-studio-authority"
            type="checkbox"
            checked={draft.studioAuthority}
            onChange={(event) => props.onChange({ studioAuthority: event.target.checked })}
          />
          <label htmlFor="role-studio-authority">
            允许管理工作台与编排角色（Manager 全权限 studioAuthority）
          </label>
        </div>
        <span className="field-hint">
          开启后该角色可作为总管管理任务空间、创建常驻角色并发起跨角色派发；普通执行角色请保持关闭。
        </span>
      </div>

      {draft.preferredRuntimeId === 'antigravity' ? (
        <div className="field-hint">
          提示：antigravity 需显式模型名（默认自动填充 gemini-4-neon），且不推荐用作只读审查席位，只读审查优先绑定 codex / pi / claude。
        </div>
      ) : null}

      {props.fallbackNote ? (
        <div className="compat-banner warn role-compat-fallback" role="status">
          <AlertTriangle size={15} aria-hidden="true" />
          <div>{props.fallbackNote}</div>
        </div>
      ) : null}

      {props.compatibilityRuntime && props.activeValidation ? (
        <div
          className={`compat-banner ${props.activeValidation.valid ? 'ok' : 'bad'}`}
          role="status"
        >
          {props.activeValidation.valid ? (
            <Check size={15} aria-hidden="true" />
          ) : (
            <AlertTriangle size={15} aria-hidden="true" />
          )}
          <div>
            <strong>
              {props.activeValidation.valid
                ? `运行时兼容性预检通过（${props.compatibilityRuntime}）`
                : `运行时兼容性预检发现 ${props.activeValidation.issues.length} 项问题（${props.compatibilityRuntime}）`}
            </strong>
            {props.activeValidation.issues.length > 0 ? (
              <ul className="issue-list">
                {props.activeValidation.issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>{issue.message}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}

      {draft.permissionMode === 'read-only' ? (
        <div className="small muted role-readonly-hint">
          <ShieldCheck size={13} aria-hidden="true" /> 只读席位用于审查、审计与 QA 旁路，不会修改工作区文件。
        </div>
      ) : null}
    </div>
  );
}
