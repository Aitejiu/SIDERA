import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquare, Plus } from 'lucide-react';

import type {
  ChatSummary,
  ModelSelection,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeModel,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, SettingsCard, StatusBadge } from '../config/layout.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import {
  SearchableModelPicker,
  ThinkingEffortPills,
  formatEffortLabel
} from './RuntimeModelSelectors.js';
import type { RoleFieldPatch } from './useRoleAutoSaveQueue.js';

const PERMISSION_MODE_LABELS: Readonly<Record<string, string>> = {
  'full-access': '完全访问',
  auto: '自动判断',
  'accept-edits': '自动接受编辑',
  plan: '仅规划',
  inherit: '跟随运行环境'
};

interface RoleGeneralTabProps {
  readonly role: RoleSummary;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimeStatuses: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly chats: readonly ChatSummary[];
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly patch: (fields: RoleFieldPatch) => void;
  readonly switchRoleRuntime: (targetRuntimeId: string) => Promise<void>;
  readonly flush: () => Promise<RoleSummary | null>;
  readonly onOpenChat: (chatId: string) => void;
  readonly onChatWithRole: (roleId: string) => void;
}

export function RoleGeneralTab({
  role,
  configs,
  runtimes,
  runtimeStatuses,
  chats,
  onRuntimeStatusUpdated,
  patch,
  switchRoleRuntime,
  flush,
  onOpenChat,
  onChatWithRole
}: RoleGeneralTabProps) {
  const [name, setName] = useState(role.name);
  const [description, setDescription] = useState(role.description);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const requestedStatus = useRef<string | null>(null);
  const roleRef = useRef(role);
  roleRef.current = role;

  useEffect(() => {
    setName(role.name);
    setDescription(role.description);
  }, [role.roleId]);

  const roleConfig = configs.find(
    (config) => config.runtimeConfigId === role.runtimeConfigId
  );
  const roleRuntime = runtimes.find(
    (runtime) => runtime.runtimeId === roleConfig?.runtimeId
  );
  const runtimeId = roleRuntime?.runtimeId;
  const status = runtimeId === undefined ? undefined : runtimeStatuses[runtimeId];

  useEffect(() => {
    if (runtimeId === undefined || status !== undefined) return;
    if (requestedStatus.current === runtimeId) return;
    requestedStatus.current = runtimeId;
    void chatApi
      .nativeStatus(runtimeId, undefined, { refresh: true })
      .then((next) => onRuntimeStatusUpdated?.(next))
      .catch(() => undefined);
  }, [onRuntimeStatusUpdated, runtimeId, status]);

  const effectiveModel = role.model ?? roleConfig?.model ?? roleConfig?.nativeDefaults?.model;
  const effectiveThinking =
    role.thinking?.variant ??
    roleConfig?.thinking?.variant ??
    roleConfig?.nativeDefaults?.thinking?.variant;
  const selectedModel =
    effectiveModel === undefined
      ? undefined
      : status?.models.find(
          (model) =>
            model.providerId === effectiveModel.providerId &&
            model.modelId === effectiveModel.modelId
        );

  const runtimeGroups = useMemo(() => groupRuntimesByKind(runtimes), [runtimes]);
  const permissionModes = useMemo(() => {
    const capability = roleRuntime?.capabilities.permissionModes;
    if (capability?.status !== 'supported') return [];
    const modes = capability.constraints.supportedModes;
    if (!Array.isArray(modes)) return [];
    return modes.filter((mode): mode is string => typeof mode === 'string');
  }, [roleRuntime]);

  const roleChats = useMemo(
    () =>
      chats
        .filter((chat) => chat.roleId === role.roleId && chat.status === 'active')
        .slice()
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, 6),
    [chats, role.roleId]
  );

  const selectRuntime = async (nextRuntimeId: string) => {
    if (nextRuntimeId === roleConfig?.runtimeId || runtimeBusy) return;
    setRuntimeBusy(true);
    setRuntimeError(null);
    try {
      await switchRoleRuntime(nextRuntimeId);
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : String(error));
    } finally {
      setRuntimeBusy(false);
    }
  };

  const selectModel = (model: RuntimeNativeModel) => {
    const selection: ModelSelection = {
      providerId: model.providerId,
      modelId: model.modelId
    };
    const keepsThinking =
      effectiveThinking !== undefined &&
      (model.efforts === undefined || model.efforts.includes(effectiveThinking));
    patch({
      model: selection,
      ...(keepsThinking ? {} : { thinking: null })
    });
  };

  const authStatus = status?.auth?.status;
  const login = async () => {
    if (runtimeId === undefined) return;
    try {
      await chatApi.openRuntimeLogin(runtimeId);
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="role-tab role-general">
      <SettingsCard
        title="基本信息"
        description="名称与简介即时保存，不需要底部的保存按钮。"
      >
        <div className="role-general__identity">
          <label className="field">
            <span>名称</span>
            <input
              value={name}
              maxLength={200}
              autoComplete="off"
              placeholder="给这个智能体起个名字"
              onChange={(event) => {
                setName(event.target.value);
                patch({ name: event.target.value });
              }}
              onBlur={() => void flush()}
            />
          </label>
          <label className="field">
            <span>一句话简介</span>
            <textarea
              value={description}
              rows={2}
              maxLength={2000}
              autoComplete="off"
              placeholder="它擅长做什么？同事会在这里看到。"
              onChange={(event) => {
                setDescription(event.target.value);
                patch({ description: event.target.value });
              }}
              onBlur={() => void flush()}
            />
          </label>
        </div>
      </SettingsCard>

      <SettingsCard
        title="运行环境与模型"
        description="选择本机 CLI。切换运行环境会自动准备底层配置并重置不兼容的模型。"
      >
        {runtimeGroups.length === 0 ? (
          <p className="config-muted-block">
            还没有已登记的本机 CLI。请先到「运行环境」页完成安装与登记。
          </p>
        ) : (
          <div className="runtime-choice-list" role="radiogroup" aria-label="运行环境">
            {runtimeGroups.map((group) => {
              const selected = group.kind === roleRuntime?.kind;
              const groupRuntimeId = group.preferred.runtimeId;
              const groupStatus =
                groupRuntimeId === undefined ? undefined : runtimeStatuses[groupRuntimeId];
              const present = groupStatus?.auth?.status === 'present';
              return (
                <button
                  key={group.kind}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`runtime-choice${selected ? ' is-selected' : ''}`}
                  disabled={runtimeBusy || groupRuntimeId === undefined}
                  onClick={() => {
                    if (groupRuntimeId !== undefined) void selectRuntime(groupRuntimeId);
                  }}
                >
                  <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={20} />
                  <span className="runtime-choice__main">
                    <strong>{group.displayName}</strong>
                    <span className="config-subline tabular-nums">
                      {formatRuntimeVersion(group.preferred.version)}
                    </span>
                  </span>
                  <span
                    className={`runtime-choice__dot${present ? ' is-ready' : ''}`}
                    title={present ? '已登录' : '账号未确认'}
                    aria-label={present ? '已登录' : '账号未确认'}
                  />
                </button>
              );
            })}
          </div>
        )}

        {roleConfig !== undefined && roleRuntime !== undefined ? (
          <div className="role-general__model">
            {status === undefined ? (
              <p className="config-loading" role="status">
                正在读取 {runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)} 的模型目录…
              </p>
            ) : (
              <>
                <SearchableModelPicker
                  models={status.models}
                  providerId={selectedModel?.providerId ?? effectiveModel?.providerId ?? ''}
                  modelId={effectiveModel?.modelId ?? ''}
                  disabled={runtimeBusy}
                  onSelectProvider={(providerId) => {
                    const picked = status.models.find(
                      (model) => model.providerId === providerId && model.isDefault === true
                    ) ??
                      status.models.find((model) => model.providerId === providerId);
                    if (picked === undefined) return;
                    const keepsThinking =
                      picked.efforts !== undefined &&
                      effectiveThinking !== undefined &&
                      picked.efforts.includes(effectiveThinking);
                    patch({
                      model: {
                        providerId: picked.providerId,
                        modelId: picked.modelId
                      },
                      ...(keepsThinking ? {} : { thinking: null })
                    });
                  }}
                  onSelectModel={selectModel}
                  emptyMessage="这个运行环境还没有报告可用模型；完成登录后会自动刷新。"
                />
                {effectiveThinking !== undefined ? (
                  <span className="config-subline">
                    当前思考强度：{formatEffortLabel(effectiveThinking)}
                  </span>
                ) : null}
                {selectedModel?.efforts !== undefined && selectedModel.efforts.length > 0 ? (
                  <div className="role-general__thinking">
                    <span className="field-label">思考强度</span>
                    <div className="role-general__thinking-row">
                      <button
                        type="button"
                        className={`thinking-pill${role.thinking === undefined ? ' is-selected' : ''}`}
                        onClick={() => patch({ thinking: null })}
                      >
                        <span className="thinking-pill__label">跟随默认</span>
                      </button>
                      <ThinkingEffortPills
                        efforts={selectedModel.efforts}
                        value={effectiveThinking ?? ''}
                        {...(selectedModel.defaultEffort === undefined
                          ? {}
                          : { defaultEffort: selectedModel.defaultEffort })}
                        onChange={(effort) => patch({ thinking: { variant: effort } })}
                      />
                    </div>
                  </div>
                ) : null}
              </>
            )}

            {authStatus !== undefined && authStatus !== 'present' ? (
              <div className="runtime-login-hint" role="status">
                <span>
                  {authStatus === 'absent'
                    ? '这个 CLI 还没有登录。可以先保存智能体，稍后再登录。'
                    : '账号状态需要重新确认；登录后模型目录会自动刷新。'}
                </span>
                <button type="button" className="quiet-button" onClick={() => void login()}>
                  打开登录终端
                </button>
              </div>
            ) : null}

            {permissionModes.length > 1 ? (
              <label className="field">
                <span>执行权限策略</span>
                <select
                  aria-label="执行权限策略"
                  value={role.permissionMode ?? 'inherit'}
                  onChange={(event) =>
                    patch({
                      permissionMode:
                        event.target.value === 'inherit'
                          ? null
                          : (event.target.value as NonNullable<
                              RoleSummary['permissionMode']
                            >)
                    })
                  }
                >
                  {permissionModes.map((mode) => (
                    <option key={mode} value={mode}>
                      {PERMISSION_MODE_LABELS[mode] ?? mode}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        ) : null}

        {runtimeError ? <ErrorNotice message={runtimeError} /> : null}
      </SettingsCard>

      <SettingsCard
        title="最近对话"
        description="继续最近一次对话，或立即开启一个新对话。"
        actions={
          <button
            type="button"
            className="primary-button"
            onClick={() => void flush().then(() => onChatWithRole(role.roleId))}
          >
            <Plus size={14} aria-hidden="true" />
            新开对话
          </button>
        }
      >
        {roleChats.length === 0 ? (
          <p className="config-muted-block">还没有对话。开始第一轮后，记录会出现在这里。</p>
        ) : (
          <ul className="role-recent-chats">
            {roleChats.map((chat) => (
              <li key={chat.chatId}>
                <button
                  type="button"
                  className="role-recent-chats__row"
                  onClick={() => onOpenChat(chat.chatId)}
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  <span className="role-recent-chats__title" title={chat.title}>
                    {chat.title || '未命名对话'}
                  </span>
                  <span className="config-subline">{formatChatTime(chat.updatedAt)}</span>
                  {chat.currentExecutionState === 'running' ? (
                    <StatusBadge tone="complete">进行中</StatusBadge>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>
    </div>
  );
}

function formatChatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit'
    }).format(date);
  }
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric'
  }).format(date);
}
