import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquare, Plus } from 'lucide-react';

import type {
  ChatSummary,
  ModelSelection,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeModel,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { ErrorNotice, SettingsCard, SettingsRow, StatusBadge } from '../config/layout.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import {
  ThinkingEffortPills,
  formatEffortLabel
} from './RuntimeModelSelectors.js';
import { ActorAvatar, AvatarPickerPopover } from './ActorAvatar.js';
import type { RoleFieldPatch, RolePatchOptions } from './useRoleAutoSaveQueue.js';

const PERMISSION_MODE_LABELS: Readonly<Record<string, string>> = {
  'full-access': '完全访问',
  auto: '自动判断',
  'accept-edits': '自动接受编辑',
  plan: '仅规划',
  inherit: '跟随运行环境'
};

const PERMISSION_MODE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'full-access': '跳过常规确认，直接执行文件修改与终端命令',
  auto: '按运行环境规则自动判断可执行操作',
  'accept-edits': '自动接受文件编辑，其余操作仍按规则确认',
  plan: '只读分析与规划，不写入文件或执行变更',
  inherit: '沿用运行环境当前的权限策略'
};

interface RoleGeneralTabProps {
  readonly role: RoleSummary;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimeStatuses: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly chats: readonly ChatSummary[];
  readonly resources?: readonly ResourceSummary[];
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly patch: (fields: RoleFieldPatch, options?: RolePatchOptions) => void;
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
  resources = [],
  onRuntimeStatusUpdated,
  patch,
  switchRoleRuntime,
  flush,
  onOpenChat,
  onChatWithRole
}: RoleGeneralTabProps) {
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const requestedStatus = useRef<string | null>(null);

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
  const selectedGroup = runtimeGroups.find((group) => group.kind === roleRuntime?.kind);
  const permissionModes = useMemo(() => {
    const capability = roleRuntime?.capabilities.permissionModes;
    if (capability?.status !== 'supported') return [];
    const modes = capability.constraints.supportedModes;
    if (!Array.isArray(modes)) return [];
    return modes.filter((mode): mode is string => typeof mode === 'string');
  }, [roleRuntime]);

  const permissionOptions = useMemo(() => {
    const options = permissionModes.map((mode) => ({
      value: mode,
      label: PERMISSION_MODE_LABELS[mode] ?? mode,
      description: PERMISSION_MODE_DESCRIPTIONS[mode]
    }));
    if (permissionModes.length > 0 && !permissionModes.includes('inherit')) {
      options.unshift({
        value: 'inherit',
        label: '默认（完全访问）',
        description: '默认直接执行文件修改与终端命令；也可在每次对话底栏随时切换'
      });
    }
    return options;
  }, [permissionModes]);

  const roleChats = useMemo(
    () =>
      chats
        .filter((chat) => chat.roleId === role.roleId && chat.status === 'active')
        .slice()
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, 5),
    [chats, role.roleId]
  );

  const resourceById = useMemo(
    () => new Map(resources.map((resource) => [resource.resourceId, resource])),
    [resources]
  );
  let skillCount = 0;
  let mcpCount = 0;
  for (const ref of role.resources) {
    const resource = resourceById.get(ref.resourceId);
    if (resource === undefined) continue;
    if (resource.kind === 'skill') skillCount += 1;
    else if (resource.kind === 'mcp') mcpCount += 1;
  }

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

  const startChat = () => {
    void flush().then((latest) => {
      if (latest !== null) onChatWithRole(latest.roleId);
    });
  };

  return (
    <div className="role-tab role-general">
      <div className="role-general__layout">
        <div className="role-general__main">
          <SettingsCard
            title="身份信息"
            description="在对话与列表中展示的智能体身份。"
          >
            <SettingsRow label="头像与标识" hint="在对话与列表中展示的专属图标">
              <div className="role-general__avatar-row">
                <AvatarPickerPopover
                  name={role.name}
                  {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
                  onChange={(avatar) => patch({ avatar }, { immediate: true })}
                />
                <span className="config-subline">
                  点击头像可选择表情与柔和底色。
                </span>
              </div>
            </SettingsRow>
            <SettingsRow label="名称" hint="简洁明确的智能体称呼">
              <input
                aria-label="名称"
                value={role.name}
                maxLength={200}
                autoComplete="off"
                placeholder="给这个智能体起个名字"
                onChange={(event) => patch({ name: event.target.value })}
                onBlur={() => void flush()}
              />
            </SettingsRow>
            <SettingsRow label="职责简介" hint="一句话概括它擅长解决的问题">
              <textarea
                aria-label="一句话简介"
                value={role.description}
                rows={2}
                maxLength={2000}
                autoComplete="off"
                placeholder="一句话描述它的专长，例如：负责全栈开发与代码审查。"
                onChange={(event) => patch({ description: event.target.value })}
                onBlur={() => void flush()}
              />
            </SettingsRow>
          </SettingsCard>

          <SettingsCard
            title="运行与权限"
            description="随时切换本机 CLI 与默认模型；已有对话会自动衔接前序上下文。"
          >
            <SettingsRow label="运行环境" hint="随时切换本机 CLI，已有对话自动衔接上下文">
              {runtimeGroups.length === 0 ? (
                <p className="config-muted-block">
                  还没有已登记的本机 CLI。请先到「运行环境」页完成安装与登记。
                </p>
              ) : (
                <div className="role-general__runtime-control">
                  <StudioSelect
                    ariaLabel="运行环境"
                    placeholder="选择本机 CLI"
                    value={selectedGroup?.kind ?? ''}
                    disabled={runtimeBusy}
                    options={runtimeGroups.map((group) => {
                      const groupStatus =
                        group.preferred.runtimeId === undefined
                          ? undefined
                          : runtimeStatuses[group.preferred.runtimeId];
                      const ready = groupStatus?.auth?.status === 'present';
                      return {
                        value: group.kind,
                        label: group.displayName,
                        description: formatRuntimeVersion(group.preferred.version),
                        badge: ready ? '已登录' : '待确认',
                        icon: (
                          <RuntimeBrandIcon
                            kind={group.kind}
                            brand={group.brand}
                            size={14}
                          />
                        )
                      };
                    })}
                    onChange={(kind) => {
                      const group = runtimeGroups.find((item) => item.kind === kind);
                      if (group?.preferred.runtimeId !== undefined) {
                        void selectRuntime(group.preferred.runtimeId);
                      }
                    }}
                  />
                  {selectedGroup !== undefined && selectedGroup.installations.length > 1 ? (
                    <StudioSelect
                      ariaLabel="已安装版本"
                      size="sm"
                      value={roleRuntime?.runtimeId ?? ''}
                      disabled={runtimeBusy}
                      options={selectedGroup.installations.map((runtime) => ({
                        value: runtime.runtimeId,
                        label: formatRuntimeVersion(runtime.version),
                        description: runtime.executablePath
                      }))}
                      onChange={(nextRuntimeId) => void selectRuntime(nextRuntimeId)}
                    />
                  ) : null}
                </div>
              )}
            </SettingsRow>

            <SettingsRow label="默认模型" hint="该智能体新开对话默认使用的模型">
              {roleConfig === undefined || roleRuntime === undefined ? (
                <p className="config-muted-block">请先绑定一个运行环境。</p>
              ) : status === undefined ? (
                <div className="role-general__skeleton" role="status" aria-label="正在读取模型目录" />
              ) : status.models.length === 0 ? (
                <p className="config-muted-block">
                  这个运行环境还没有报告可用模型；完成登录后会自动刷新。
                </p>
              ) : (
                <StudioSelect
                  ariaLabel="默认模型"
                  placeholder="跟随运行环境默认"
                  value={
                    effectiveModel === undefined
                      ? ''
                      : `${effectiveModel.providerId}/${effectiveModel.modelId}`
                  }
                  searchable={status.models.length > 8}
                  disabled={runtimeBusy}
                  options={status.models.map((model) => ({
                    value: `${model.providerId}/${model.modelId}`,
                    label: model.displayName ?? model.modelId,
                    description: model.providerId,
                    badge: model.isDefault === true ? '默认' : undefined
                  }))}
                  onChange={(key) => {
                    const model = status.models.find(
                      (item) => `${item.providerId}/${item.modelId}` === key
                    );
                    if (model !== undefined) selectModel(model);
                  }}
                />
              )}
            </SettingsRow>

            {selectedModel?.efforts !== undefined && selectedModel.efforts.length > 0 ? (
              <SettingsRow label="思考强度" hint="仅影响该智能体新开的对话">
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
              </SettingsRow>
            ) : null}

            {permissionOptions.length > 1 ? (
              <SettingsRow label="执行权限策略" hint="按该本机 CLI 实际支持的策略选择">
                <div className="role-general__permission">
                  <StudioSelect
                    ariaLabel="执行权限策略"
                    size="sm"
                    value={role.permissionMode ?? 'inherit'}
                    options={permissionOptions}
                    onChange={(mode) =>
                      patch({
                        permissionMode:
                          mode === 'inherit'
                            ? null
                            : (mode as NonNullable<RoleSummary['permissionMode']>)
                      })
                    }
                  />
                </div>
              </SettingsRow>
            ) : null}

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
            {runtimeError ? <ErrorNotice message={runtimeError} /> : null}
          </SettingsCard>
        </div>

        <aside className="role-general__aside" aria-label="智能体名片预览">
          <div className="role-preview-card">
            <ActorAvatar
              name={role.name || '新智能体'}
              {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
              size={44}
            />
            <strong className="role-preview-card__name">
              {role.name || '未命名的智能体'}
            </strong>
            <p className="role-preview-card__description">
              {role.description || '还没有简介。'}
            </p>
            <div className="role-preview-card__meta">
              {roleRuntime !== undefined ? (
                <>
                  <RuntimeBrandIcon
                    kind={roleRuntime.kind}
                    brand={roleRuntime.brand}
                    size={14}
                  />
                  <span>{runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)}</span>
                </>
              ) : (
                <span className="config-muted">未绑定运行环境</span>
              )}
              {effectiveModel !== undefined ? (
                <span className="role-preview-card__model">
                  {effectiveModel.modelId}
                  {effectiveThinking !== undefined
                    ? ` · ${formatEffortLabel(effectiveThinking)}`
                    : ''}
                </span>
              ) : null}
            </div>
            <span className="role-preview-card__capabilities">
              {skillCount} 技能 · {mcpCount} MCP
            </span>
            <button
              type="button"
              className="primary-button role-preview-card__start"
              disabled={role.archived}
              onClick={startChat}
            >
              <Plus size={14} aria-hidden="true" />
              新开对话
            </button>
          </div>

          <div className="role-recent-card">
            <header className="role-recent-card__header">
              <h2>最近对话</h2>
              <span className="config-subline tabular-nums">{roleChats.length}</span>
            </header>
            {roleChats.length === 0 ? (
              <p className="config-muted-block">还没有对话。</p>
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
          </div>
        </aside>
      </div>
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
