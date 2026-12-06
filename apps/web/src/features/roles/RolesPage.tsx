import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  Archive,
  MessageSquare,
  Plus,
  RefreshCw,
  Search
} from 'lucide-react';

import type {
  ChatSummary,
  CredentialSummary,
  ResolvedExecutionAssignment,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { useObjectSaving } from '../../app/objectSave.js';
import {
  CREATE_AGENT_TASK_KEY,
  clearCreateAgentSession,
  readCreateAgentSave
} from './createAgentSession.js';
import { NewAgentDialog, type RoleCreatedOptions } from './NewAgentDialog.js';
import { formatEffortLabel } from './RuntimeModelSelectors.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { formatRuntimeVersion, runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import { RowMenu } from '../config/RowMenu.js';
import { missingLabel, modelLabel } from '../config/format.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';

interface RolesPageProps {
  readonly roles: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly chats: readonly ChatSummary[];
  readonly chatsLoading?: boolean;
  readonly chatsError?: string | null;
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly resources?: readonly ResourceSummary[];
  readonly discovery: RuntimeDiscoveryResult | null;
  readonly discoveryLoading: boolean;
  readonly discoveryError: string | null;
  readonly credentials: readonly CredentialSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onOpenRole: (roleId: string) => void;
  readonly onChatWithRole?: (roleId: string) => void;
  readonly onRoleCreated?: (role: RoleSummary, options?: RoleCreatedOptions) => void;
  readonly onRolesChanged: () => void;
  readonly onRefreshDiscovery: () => void;
  readonly onRuntimeRegistered: (runtime: RuntimeInstallation) => void;
  readonly onOpenConnections: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenRuntimeConfigs: () => void;
}

type Resolution = { readonly value?: ResolvedExecutionAssignment; readonly error?: string };

function readiness(role: RoleSummary): { label: string; tone: StatusTone } {
  if (role.archived) return { label: '已归档', tone: 'neutral' };
  if (role.runnable) return { label: '已就绪', tone: 'neutral' };
  return { label: '待补全配置', tone: 'attention' };
}

export function RolesPage({
  roles,
  configs,
  chats,
  chatsLoading = false,
  chatsError = null,
  runtimes,
  runtimePreferences = {},
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  resources = [],
  discovery,
  discoveryLoading,
  discoveryError,
  credentials,
  loading,
  error,
  onRetry,
  onOpenRole,
  onChatWithRole,
  onRoleCreated,
  onRolesChanged,
  onRefreshDiscovery,
  onRuntimeRegistered,
  onOpenConnections,
  onOpenRuntimes,
  onOpenRuntimeConfigs
}: RolesPageProps) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [resolutions, setResolutions] = useState<ReadonlyMap<string, Resolution>>(new Map());
  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const createTriggerRef = useRef<HTMLButtonElement | null>(null);
  const savingCreate = useObjectSaving(CREATE_AGENT_TASK_KEY);
  const [, refreshCreateSession] = useState(0);
  const createSave = readCreateAgentSave();

  useEffect(() => {
    if (createSave?.roleId !== null && createSave?.roleId !== undefined) onRolesChanged();
  }, [createSave?.roleId, onRolesChanged]);

  const openCreate = (event: MouseEvent<HTMLButtonElement>) => {
    if (savingCreate) return;
    createTriggerRef.current = event.currentTarget;
    if (createSave?.roleId !== null && createSave?.roleId !== undefined) clearCreateAgentSession();
    setCreateOpen(true);
  };
  const closeCreate = () => {
    setCreateOpen(false);
    requestAnimationFrame(() => createTriggerRef.current?.focus());
  };

  const current = useMemo(() => roles.filter((role) => !role.archived), [roles]);
  const archived = useMemo(() => roles.filter((role) => role.archived), [roles]);
  const scoped = scope === 'archived' ? archived : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((role) =>
            [role.name, role.description].some((value) =>
              value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, scoped]
  );
  const narrowed = query !== '';
  const latestChats = useMemo(() => {
    const map = new Map<string, ChatSummary>();
    for (const chat of chats) {
      const existing = map.get(chat.roleId);
      if (existing === undefined || chat.updatedAt > existing.updatedAt) map.set(chat.roleId, chat);
    }
    return map;
  }, [chats]);

  useEffect(() => {
    const active = visible.filter((role) => !role.archived);
    if (active.length === 0) return;
    let cancelled = false;
    setResolutions((previous) => {
      const next = new Map(previous);
      for (const role of active) next.delete(role.roleId);
      return next;
    });
    void Promise.all(
      active.map(async (role) => {
        try {
          const value = await chatApi.resolveRole(role.roleId, role.revision);
          return [role.roleId, { value }] as const;
        } catch (resolutionError) {
          return [
            role.roleId,
            {
              error:
                resolutionError instanceof Error
                  ? resolutionError.message
                  : String(resolutionError)
            }
          ] as const;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      setResolutions((previous) => {
        const next = new Map(previous);
        for (const [id, resolution] of entries) next.set(id, resolution);
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  const archive = async (role: RoleSummary) => {
    if (!window.confirm(`归档「${role.name || role.roleId}」？已有聊天和记录会保留，目录默认不再显示。`)) return;
    setBusyId(role.roleId);
    setActionError(null);
    try {
      await chatApi.archiveRole(role.roleId, role.revision);
      onRolesChanged();
    } catch (archiveError) {
      setActionError(archiveError instanceof Error ? archiveError.message : String(archiveError));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <section
        className="config-page roles-directory"
        aria-labelledby="roles-title"
        hidden={createOpen}
      >
        {createSave?.roleId !== null && createSave?.roleId !== undefined ? (
          <div className="config-notice config-success" role="status">
            <span>已创建角色：{createSave.roleName ?? '新角色'}。</span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => {
                const roleId = createSave.roleId!;
                clearCreateAgentSession();
                onOpenRole(roleId);
              }}
            >
              打开角色
            </button>
            <button
              type="button"
              className="quiet-button"
              onClick={() => {
                clearCreateAgentSession();
                refreshCreateSession((value) => value + 1);
              }}
            >
              清除
            </button>
          </div>
        ) : createSave !== undefined &&
          (savingCreate ||
            createSave.writeUncertain !== null ||
            createSave.createdConfigId !== null ||
            createSave.error !== null) ? (
          <div className="config-notice config-notice--attention" role="status">
            <span>
              {savingCreate
                ? '上次创建仍在保存；草稿和回执已保留。'
                : createSave.writeUncertain !== null
                  ? '上次写入结果未确认；草稿、回执和写入锁已保留。'
                  : createSave.createdConfigId !== null
                    ? '上次运行配置已创建，角色尚未完成。'
                    : '上次创建未完成；草稿已保留。'}
            </span>
            <button
              type="button"
              className="quiet-button"
              disabled={savingCreate}
              onClick={() => setCreateOpen(true)}
            >
              继续未完成创建
            </button>
          </div>
        ) : null}

        <PageHeader
          title="智能体"
          count={scoped.length}
          description="管理本机智能体的运行时、模型、指令与能力挂载；点击行查看详情，或直接开始对话。"
          actions={
            <>
              <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
                <RefreshCw size={14} aria-hidden="true" />
                刷新目录
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={openCreate}
                disabled={savingCreate}
              >
                <Plus size={14} aria-hidden="true" />
                新建智能体
              </button>
            </>
          }
        />

        <div className="config-toolbar" role="search">
          <label className="config-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索智能体"
              placeholder="搜索名称或简介…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <div className="segmented" role="group" aria-label="智能体范围">
            <button
              type="button"
              aria-pressed={scope === 'current'}
              onClick={() => setScope('current')}
            >
              当前 <span>{current.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={scope === 'archived'}
              onClick={() => setScope('archived')}
            >
              已归档 <span>{archived.length}</span>
            </button>
          </div>
          {narrowed ? (
            <span className="config-result-count" role="status">
              匹配 {visible.length} / {scoped.length}
            </span>
          ) : null}
        </div>

        {actionError ? <ErrorNotice message={actionError} /> : null}
        {loading ? (
          <LoadingState label="正在读取智能体目录…" />
        ) : error ? (
          <ErrorNotice message={error} onRetry={onRetry} />
        ) : visible.length === 0 ? (
          narrowed ? (
            <EmptyState
              title="没有匹配的智能体"
              description={`没有智能体匹配 “${search.trim()}”。可以清除搜索查看全部。`}
              action={
                <button type="button" className="quiet-button" onClick={() => setSearch('')}>
                  清除搜索
                </button>
              }
            />
          ) : scope === 'archived' ? (
            <EmptyState title="还没有已归档智能体" description="归档后的智能体会出现在这里。" />
          ) : (
            <EmptyState
              title="还没有智能体"
              description="创建一个智能体，选择本机 CLI 与模型后即可直接开始对话。"
              action={
                <button
                  type="button"
                  className="primary-button"
                  onClick={openCreate}
                  disabled={savingCreate}
                >
                  <Plus size={14} aria-hidden="true" />
                  新建智能体
                </button>
              }
            />
          )
        ) : (
          <div className="config-table-wrap">
            <table className="config-table roles-directory__table">
              <thead>
                <tr>
                  <th scope="col">智能体</th>
                  <th scope="col">状态</th>
                  <th scope="col">Runtime</th>
                  <th scope="col">有效模型</th>
                  <th scope="col">最近对话</th>
                  <th scope="col"><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {visible.map((role) => {
                  const state = readiness(role);
                  const resolution = resolutions.get(role.roleId);
                  const roleConfig = configs.find(
                    (config) => config.runtimeConfigId === role.runtimeConfigId
                  );
                  const roleRuntime = runtimes.find(
                    (runtime) =>
                      runtime.runtimeId === (resolution?.value?.runtimeId ?? roleConfig?.runtimeId)
                  );
                  const effectiveModel =
                    resolution?.value?.settings.model ??
                    role.model ??
                    roleConfig?.model ??
                    roleConfig?.nativeDefaults?.model;
                  const effectiveThinking =
                    resolution?.value?.settings.thinking?.variant ??
                    role.thinking?.variant ??
                    roleConfig?.thinking?.variant ??
                    roleConfig?.nativeDefaults?.thinking?.variant;
                  const modelText =
                    effectiveModel !== undefined ? modelLabel(effectiveModel) : '未配置模型';

                  return (
                    <tr
                      key={role.roleId}
                      className="config-row-clickable"
                      tabIndex={0}
                      aria-label={`打开 ${role.name || role.roleId}`}
                      onClick={(event) => {
                        if (
                          event.button !== 0 ||
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey ||
                          window.getSelection()?.toString() ||
                          (event.target instanceof Element &&
                            event.target.closest('button, a, input, select, textarea, [role="menu"]'))
                        ) {
                          return;
                        }
                        onOpenRole(role.roleId);
                      }}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        onOpenRole(role.roleId);
                      }}
                    >
                      <td>
                        <div className="config-identity">
                          <span className="config-avatar" aria-hidden="true">
                            {role.name.trim().charAt(0) || '?'}
                          </span>
                          <div>
                            <button
                              type="button"
                              className="config-link"
                              title={role.name || '未命名智能体'}
                              onClick={() => onOpenRole(role.roleId)}
                            >
                              {role.name || '未命名智能体'}
                            </button>
                            {role.description ? (
                              <span className="config-subline" title={role.description}>
                                {role.description}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        {role.runnable && !role.archived ? (
                          <span className="role-status-text">已就绪</span>
                        ) : (
                          <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                        )}
                        {role.missing.length > 0 ? (
                          <span className="config-subline">
                            {role.missing.map(missingLabel).join('、')}
                          </span>
                        ) : null}
                      </td>
                      <td>
                        {roleRuntime ? (
                          <span className="roles-runtime-cell">
                            <RuntimeBrandIcon
                              kind={roleRuntime.kind}
                              brand={roleRuntime.brand}
                              size={15}
                            />
                            <span>
                              <strong>{runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)}</strong>
                              <span className="config-subline tabular-nums">
                                {formatRuntimeVersion(roleRuntime.version)}
                              </span>
                            </span>
                          </span>
                        ) : (
                          <span className="config-muted">未绑定</span>
                        )}
                      </td>
                      <td>
                        <span className="config-truncate config-mono" title={modelText}>
                          {modelText}
                        </span>
                        {effectiveThinking ? (
                          <span className="config-subline">
                            思考：{formatEffortLabel(effectiveThinking)}
                          </span>
                        ) : null}
                      </td>
                      <td>
                        {latestChats.get(role.roleId) ? (
                          <span
                            className="config-truncate"
                            title={latestChats.get(role.roleId)?.title}
                          >
                            {latestChats.get(role.roleId)?.title}
                          </span>
                        ) : chatsLoading ? (
                          <span className="config-muted">正在读取</span>
                        ) : chatsError ? (
                          <span className="config-muted">读取失败</span>
                        ) : (
                          <span className="config-muted">暂无对话</span>
                        )}
                      </td>
                      <td className="config-row-actions">
                        <div className="roles-row-action-group">
                          {role.runnable && !role.archived && onChatWithRole ? (
                            <button
                              type="button"
                              className="quiet-button roles-quick-chat"
                              onClick={() => onChatWithRole(role.roleId)}
                            >
                              <MessageSquare size={13} aria-hidden="true" />
                              对话
                            </button>
                          ) : null}
                          <RowMenu
                            label={role.name || role.roleId}
                            items={[
                              {
                                label: '打开',
                                onSelect: () => onOpenRole(role.roleId)
                              },
                              ...(role.archived
                                ? []
                                : [
                                    {
                                      label: '归档',
                                      icon: <Archive size={13} aria-hidden="true" />,
                                      danger: true,
                                      disabled: busyId === role.roleId,
                                      onSelect: () => void archive(role)
                                    }
                                  ])
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {createOpen ? (
        <NewAgentDialog
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={runtimeStatuses}
          {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
          resources={resources}
          discovery={discovery}
          discoveryLoading={discoveryLoading}
          discoveryError={discoveryError}
          credentials={credentials}
          onClose={closeCreate}
          onCreated={(role, options) => {
            clearCreateAgentSession();
            setCreateOpen(false);
            if (onRoleCreated) {
              onRoleCreated(role, options);
            } else {
              onRolesChanged();
              onOpenRole(role.roleId);
            }
          }}
          onRefreshDiscovery={onRefreshDiscovery}
          onRuntimeRegistered={onRuntimeRegistered}
          onOpenConnections={onOpenConnections}
          onOpenRuntimes={onOpenRuntimes}
          onOpenRuntimeConfigs={onOpenRuntimeConfigs}
        />
      ) : null}
    </>
  );
}
