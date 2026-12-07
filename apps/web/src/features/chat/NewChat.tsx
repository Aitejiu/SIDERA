import { useEffect, useMemo, useState } from 'react';
import { AlertCircle } from 'lucide-react';

import type {
  ExecutionPermissionMode,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from './types.js';
import { missingLabel } from '../config/format.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { formatEffortLabel } from '../roles/RuntimeModelSelectors.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import {
  PermissionModeMenu,
  resolveSupportedPermissionModes
} from './PermissionModeMenu.js';
import { WorkspaceDirectoryPicker } from './WorkspaceDirectoryPicker.js';

interface NewChatProps {
  readonly roles: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly resources?: readonly ResourceSummary[];
  readonly initialRoleId?: string;
  readonly initialDirectory?: string;
  readonly loading: boolean;
  readonly error: string | null;
  readonly busy: boolean;
  readonly submitError: string | null;
  readonly onCreate: (
    roleId: string,
    directory: string | undefined,
    permissionMode?: ExecutionPermissionMode
  ) => Promise<void>;
  readonly onCancel: () => void;
}

export function NewChat({
  roles,
  configs = [],
  runtimes = [],
  resources = [],
  initialRoleId,
  initialDirectory,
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
  const [directory, setDirectory] = useState<string | undefined>(initialDirectory);
  const [permissionOverride, setPermissionOverride] = useState<ExecutionPermissionMode | null>(
    null
  );

  useEffect(() => {
    setPermissionOverride(null);
  }, [roleId]);

  useEffect(() => {
    setDirectory(initialDirectory);
  }, [initialDirectory]);

  const selectedRole = useMemo(
    () => available.find((role) => role.roleId === roleId),
    [available, roleId]
  );
  const selectedConfig = useMemo(
    () => configs.find((item) => item.runtimeConfigId === selectedRole?.runtimeConfigId),
    [configs, selectedRole?.runtimeConfigId]
  );
  const selectedRuntime = useMemo(
    () =>
      selectedConfig?.runtimeId
        ? runtimes.find((item) => item.runtimeId === selectedConfig.runtimeId)
        : undefined,
    [runtimes, selectedConfig?.runtimeId]
  );
  const supportedModes = useMemo(
    () => resolveSupportedPermissionModes(selectedRuntime),
    [selectedRuntime]
  );
  const roleDefaultPermissionMode: ExecutionPermissionMode =
    selectedRole?.permissionMode ?? 'full-access';
  const effectivePermissionMode: ExecutionPermissionMode =
    permissionOverride ?? roleDefaultPermissionMode;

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
          <h2 id="new-chat-heading">选择一个智能体</h2>
          <p>创建聊天不会启动模型，也不会发送第一条消息。你可以先确认智能体和项目目录。</p>
        </header>

        {loading ? <p className="muted">正在读取智能体…</p> : null}
        {error ? (
          <div className="notice notice-error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}

        {!loading && !error && available.length === 0 ? (
          <div className="notice">
            <strong>没有可用智能体。</strong>
            <p>智能体尚未创建、已归档或运行环境未就绪。可先前往「智能体」页面检查配置。</p>
          </div>
        ) : null}

        {blockedRole ? (
          <div className="notice notice-warn" role="status">
            <strong>「{blockedRole.name || blockedRole.roleId}」暂时不能开始聊天。</strong>
            <p>
              {blockedRole.archived
                ? '该智能体已归档。'
                : `配置不完整：${[
                    ...new Set(
                      blockedRole.missing.map((missing) => missingLabel(missing, resources))
                    )
                  ].join('、') || '未提供原因'}。请先在智能体设置中补齐并保存。`}
            </p>
          </div>
        ) : null}

        {available.length > 0 ? (
          <div className="role-picker" role="radiogroup" aria-label="选择智能体">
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
                  <ActorAvatar name={role.name} avatar={role.avatar} size={34} />
                  <span className="role-option__body">
                    <strong>{role.name}</strong>
                    <span>{role.description || '未提供智能体说明'}</span>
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

        <div className="new-chat__options" role="group" aria-label="初始工作区与权限设置">
          <div className="new-chat__option-pills">
            <WorkspaceDirectoryPicker
              value={directory}
              allowClear
              disabled={busy || roleId === '' || available.length === 0}
              busy={busy}
              onSelect={(nextDir) => {
                setDirectory(nextDir);
              }}
              onClear={() => setDirectory(undefined)}
            />
            <PermissionModeMenu
              value={effectivePermissionMode}
              isOverride={
                permissionOverride !== null && permissionOverride !== roleDefaultPermissionMode
              }
              supportedModes={supportedModes}
              disabled={busy || roleId === '' || available.length === 0}
              busy={busy}
              onSelect={(mode) => {
                if (mode === null || mode === roleDefaultPermissionMode) {
                  setPermissionOverride(null);
                } else {
                  setPermissionOverride(mode);
                }
              }}
            />
          </div>
          <small className="new-chat__hint">
            工作区目录与权限模式只作用于当前新建对话；创建后也可在输入框随时调整或输入 `/cd`、`/permission`。
          </small>
        </div>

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
            onClick={() =>
              void onCreate(
                roleId,
                directory?.trim() || undefined,
                permissionOverride !== null ? permissionOverride : undefined
              )
            }
          >
            {busy ? '正在创建…' : '创建聊天'}
          </button>
        </div>
      </div>
    </section>
  );
}
