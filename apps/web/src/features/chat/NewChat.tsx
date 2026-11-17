import { useEffect, useMemo, useState } from 'react';
import { AlertCircle } from 'lucide-react';

import type { RoleSummary } from './types.js';

interface NewChatProps {
  readonly roles: readonly RoleSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly busy: boolean;
  readonly submitError: string | null;
  readonly onCreate: (roleId: string, directory: string | undefined) => Promise<void>;
  readonly onCancel: () => void;
}

export function NewChat({
  roles,
  loading,
  error,
  busy,
  submitError,
  onCreate,
  onCancel
}: NewChatProps) {
  const available = useMemo(
    () => roles.filter((role) => !role.archived && role.runnable),
    [roles]
  );
  const [roleId, setRoleId] = useState(available[0]?.roleId ?? '');
  const [directory, setDirectory] = useState('');

  useEffect(() => {
    if (available.some((role) => role.roleId === roleId)) return;
    setRoleId(available[0]?.roleId ?? '');
  }, [available, roleId]);

  return (
    <section className="new-chat" aria-labelledby="new-chat-heading">
      <div className="new-chat__card">
        <header>
          <p className="overline">新聊天</p>
          <h2 id="new-chat-heading">选择一个角色</h2>
          <p>创建聊天不会启动模型，也不会发送第一条消息。你可以先确认角色和项目目录。</p>
        </header>

        {loading ? <p className="muted">正在读取角色…</p> : null}
        {error ? (
          <div className="notice notice-error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}

        {!loading && !error && available.length === 0 ? (
          <div className="notice">
            <strong>没有可用角色。</strong>
            <p>角色尚未配置、被归档或缺少运行时配置。角色配置页将在后续版本开放。</p>
          </div>
        ) : null}

        {available.length > 0 ? (
          <div className="role-picker" role="radiogroup" aria-label="选择角色">
            {available.map((role) => {
              const selected = role.roleId === roleId;
              return (
                <button
                  key={role.roleId}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`role-option${selected ? ' is-selected' : ''}`}
                  onClick={() => setRoleId(role.roleId)}
                >
                  <span className="role-option__avatar" aria-hidden="true">
                    {role.name.trim().charAt(0) || '?'}
                  </span>
                  <span className="role-option__body">
                    <strong>{role.name}</strong>
                    <span>{role.description || '未提供角色说明'}</span>
                    {role.model ? (
                      <small>
                        {role.model.providerId} / {role.model.modelId}
                        {role.model.variant ? ` · ${role.model.variant}` : ''}
                      </small>
                    ) : (
                      <small>模型未核验</small>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        <label className="field">
          <span>初始项目目录（可选）</span>
          <input
            value={directory}
            onChange={(event) => setDirectory(event.target.value)}
            placeholder="留空则不关联项目目录"
            spellCheck={false}
          />
          <small>只用于本聊天的项目上下文；已有聊天更换目录将通过后续 `/cd` 控制输入完成。</small>
        </label>

        {submitError ? (
          <p className="form-error" role="alert">
            {submitError}
          </p>
        ) : null}

        <div className="new-chat__actions">
          <button type="button" className="quiet-button" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy || roleId === '' || available.length === 0}
            onClick={() => void onCreate(roleId, directory.trim() || undefined)}
          >
            {busy ? '正在创建…' : '创建聊天'}
          </button>
        </div>
      </div>
    </section>
  );
}
