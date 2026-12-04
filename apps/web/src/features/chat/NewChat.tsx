import { useEffect, useMemo, useState } from 'react';
import { AlertCircle } from 'lucide-react';

import type {
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from './types.js';
import { missingLabel } from '../config/format.js';
import { formatEffortLabel } from '../roles/RuntimeModelSelectors.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';

interface NewChatProps {
  readonly roles: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly initialRoleId?: string;
  readonly loading: boolean;
  readonly error: string | null;
  readonly busy: boolean;
  readonly submitError: string | null;
  readonly onCreate: (roleId: string, directory: string | undefined) => Promise<void>;
  readonly onCancel: () => void;
}

export function NewChat({
  roles,
  configs = [],
  runtimes = [],
  initialRoleId,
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
  const requestedRole = initialRoleId === undefined
    ? undefined
    : roles.find((role) => role.roleId === initialRoleId);
  const initialAvailable =
    initialRoleId !== undefined && available.some((role) => role.roleId === initialRoleId);
  const initialBlocked = initialRoleId !== undefined && !initialAvailable;
  const [roleId, setRoleId] = useState(
    initialBlocked ? '' : available[0]?.roleId ?? ''
  );
  const [directory, setDirectory] = useState('');

  useEffect(() => {
    if (initialRoleId !== undefined && available.some((role) => role.roleId === initialRoleId)) {
      setRoleId(initialRoleId);
      return;
    }
    if (available.some((role) => role.roleId === roleId)) return;
    if (initialBlocked && roleId === '') return;
    setRoleId(available[0]?.roleId ?? '');
  }, [available, initialBlocked, initialRoleId, roleId]);

  const blockedRole =
    requestedRole !== undefined && (requestedRole.archived || !requestedRole.runnable)
      ? requestedRole
      : undefined;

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
            <p>角色尚未配置、被归档或缺少运行时配置。可先到“智能体”目录补齐运行配置。</p>
          </div>
        ) : null}

        {blockedRole ? (
          <div className="notice notice-warn" role="status">
            <strong>「{blockedRole.name || blockedRole.roleId}」暂时不能开始聊天。</strong>
            <p>
              {blockedRole.archived
                ? '该角色已归档。'
                : `配置不完整：${blockedRole.missing.map(missingLabel).join('、') || '未提供原因'}。请先在角色设置中补齐并保存。`}
            </p>
          </div>
        ) : null}

        {available.length > 0 ? (
          <div className="role-picker" role="radiogroup" aria-label="选择角色">
            {available.map((role) => {
              const selected = role.roleId === roleId;
              const config = configs.find((item) => item.runtimeConfigId === role.runtimeConfigId);
              const runtime = config?.runtimeId
                ? runtimes.find((item) => item.runtimeId === config.runtimeId)
                : undefined;
              const effectiveModel = role.model ?? config?.model ?? config?.nativeDefaults?.model;
              const effectiveThinking =
                role.thinking?.variant ??
                config?.thinking?.variant ??
                config?.nativeDefaults?.thinking?.variant;
              const runtimeName = runtime
                ? runtimeDisplayName(runtime.kind, runtime.brand)
                : config?.name;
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
                    <small className="role-option__runtime-meta">
                      {runtime ? (
                        <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={14} />
                      ) : null}
                      <span>
                        {[
                          runtimeName,
                          effectiveModel
                            ? `${effectiveModel.providerId} / ${effectiveModel.modelId}${effectiveModel.variant ? ` · ${effectiveModel.variant}` : ''}`
                            : config
                              ? '沿用运行时默认模型'
                              : '尚未绑定模型',
                          effectiveThinking ? `思考：${formatEffortLabel(effectiveThinking)}` : null
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </small>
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
          <small>只用于本聊天的项目上下文；已有聊天可在输入框提交 `/cd &lt;路径&gt;` 有序切换，执行前不会改变目录。</small>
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
