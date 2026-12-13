import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Copy, MessageSquare, Plus, Search, SlidersHorizontal } from 'lucide-react';

import type {
  ChatSummary,
  CredentialSummary,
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
import { ActorAvatar } from './ActorAvatar.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import {
  StudioContextMenu,
  useContextMenuTrigger,
  type StudioContextMenuAnchor,
  type StudioContextMenuItem
} from '../../shared/ui/StudioContextMenu.js';
import { modelLabel } from '../config/format.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge
} from '../config/layout.js';
import { isManagedMemoryResource } from './resources/resourceRefs.js';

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
  readonly onReloadResources?: () => void;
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
  onReloadResources
}: RolesPageProps) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [dialog, setDialog] = useState<{ readonly template?: RoleSummary } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [roleMenu, setRoleMenu] = useState<{
    readonly role: RoleSummary;
    readonly anchor: StudioContextMenuAnchor;
  } | null>(null);
  const openRoleMenu = useCallback(
    (role: RoleSummary, anchor: StudioContextMenuAnchor) => {
      setRoleMenu({ role, anchor });
    },
    []
  );
  const bindRoleMenu = useContextMenuTrigger(openRoleMenu);
  const createTriggerRef = useRef<HTMLButtonElement | null>(null);
  const savingCreate = useObjectSaving(CREATE_AGENT_TASK_KEY);
  const [, refreshCreateSession] = useState(0);
  const createSave = readCreateAgentSave();

  useEffect(() => {
    if (createSave?.roleId !== null && createSave?.roleId !== undefined) onRolesChanged();
  }, [createSave?.roleId, onRolesChanged]);

  const openCreate = (trigger: HTMLElement | null, template?: RoleSummary) => {
    if (savingCreate) return;
    createTriggerRef.current =
      trigger instanceof HTMLButtonElement ? trigger : null;
    if (createSave?.roleId !== null && createSave?.roleId !== undefined) clearCreateAgentSession();
    setDialog(template === undefined ? {} : { template });
  };

  const closeDialog = () => {
    setDialog(null);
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
  const resourcesById = useMemo(
    () => new Map(resources.map((resource) => [resource.resourceId, resource])),
    [resources]
  );

  const capabilityLabel = (role: RoleSummary): string => {
    let skills = 0;
    let mcp = 0;
    for (const ref of role.resources) {
      const resource = resourcesById.get(ref.resourceId);
      if (resource === undefined) continue;
      if (isManagedMemoryResource(resource)) mcp += 1;
      else if (resource.kind === 'skill') skills += 1;
      else if (resource.kind === 'mcp') mcp += 1;
    }
    if (skills === 0 && mcp === 0) return '未挂载能力';
    return [skills > 0 ? `${skills} 技能` : '', mcp > 0 ? `${mcp} MCP` : '']
      .filter((part) => part !== '')
      .join(' · ');
  };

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
        hidden={dialog !== null}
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
              onClick={(event) => openCreate(event.currentTarget)}
            >
              继续未完成创建
            </button>
          </div>
        ) : null}

        <PageHeader
          title="智能体"
          count={current.length}
          actions={
            <button
              type="button"
              className="primary-button"
              onClick={(event) => openCreate(event.currentTarget)}
              disabled={savingCreate}
            >
              <Plus size={14} aria-hidden="true" />
              新建智能体
            </button>
          }
        />

        <div className="config-toolbar roles-toolbar" role="search">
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
              使用中 <span>{current.length}</span>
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
                  onClick={(event) => openCreate(event.currentTarget)}
                  disabled={savingCreate}
                >
                  <Plus size={14} aria-hidden="true" />
                  新建智能体
                </button>
              }
            />
          )
        ) : (
          <div className="config-table-wrap roles-list-wrap">
            <table className="config-table roles-list">
              <thead>
                <tr>
                  <th scope="col">智能体</th>
                  <th scope="col">运行环境与模型</th>
                  <th scope="col">能力挂载</th>
                  <th scope="col">状态</th>
                  <th scope="col">最近对话</th>
                  <th scope="col"><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {visible.map((role) => {
                  const roleConfig = configs.find(
                    (config) => config.runtimeConfigId === role.runtimeConfigId
                  );
                  const roleRuntime = runtimes.find(
                    (runtime) => runtime.runtimeId === roleConfig?.runtimeId
                  );
                  const effectiveModel =
                    role.model ?? roleConfig?.model ?? roleConfig?.nativeDefaults?.model;
                  const latestChat = latestChats.get(role.roleId);
                  const menuHandlers = bindRoleMenu(role);
                  return (
                    <tr
                      key={role.roleId}
                      className="config-row-clickable"
                      tabIndex={0}
                      aria-label={`打开 ${role.name || role.roleId}`}
                      onContextMenu={menuHandlers.onContextMenu}
                      onTouchStart={menuHandlers.onTouchStart}
                      onTouchMove={menuHandlers.onTouchMove}
                      onTouchEnd={menuHandlers.onTouchEnd}
                      onTouchCancel={menuHandlers.onTouchCancel}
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
                        menuHandlers.onKeyDown(event);
                        if (event.defaultPrevented) return;
                        if (event.target !== event.currentTarget) return;
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        onOpenRole(role.roleId);
                      }}
                    >
                      <td>
                        <div className="role-list-identity">
                          <ActorAvatar
                            name={role.name}
                            {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
                            size={34}
                          />
                          <div>
                            <button
                              type="button"
                              className="config-link"
                              title={role.name || '未命名智能体'}
                              onClick={() => onOpenRole(role.roleId)}
                            >
                              {role.name || '未命名智能体'}
                            </button>
                            <span className="config-subline" title={role.description}>
                              {role.description || '没有简介'}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>
                        {roleRuntime ? (
                          <span className="roles-runtime-cell">
                            <RuntimeBrandIcon
                              kind={roleRuntime.kind}
                              brand={roleRuntime.brand}
                              size={16}
                            />
                            <span>
                              <strong>
                                {runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)}
                              </strong>
                              <span className="config-subline">
                                {effectiveModel ? modelLabel(effectiveModel) : '未配置模型'}
                              </span>
                            </span>
                            <span
                              className={`runtime-choice__dot${
                                role.runnable ? ' is-ready' : ''
                              }`}
                              title={role.runnable ? '已就绪' : '待补全配置'}
                              aria-hidden="true"
                            />
                          </span>
                        ) : (
                          <span className="config-muted">未绑定运行环境</span>
                        )}
                      </td>
                      <td>
                        <span className="config-subline">{capabilityLabel(role)}</span>
                      </td>
                      <td>
                        {role.archived ? (
                          <StatusBadge tone="neutral">已归档</StatusBadge>
                        ) : role.runnable ? (
                          <StatusBadge tone="complete">就绪</StatusBadge>
                        ) : (
                          <StatusBadge tone="attention">待补全配置</StatusBadge>
                        )}
                      </td>
                      <td>
                        {latestChat ? (
                          <span className="config-truncate" title={latestChat.title}>
                            {latestChat.title}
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
                          {!role.archived && onChatWithRole ? (
                            <button
                              type="button"
                              className="quiet-button roles-quick-chat"
                              disabled={!role.runnable}
                              onClick={() => onChatWithRole(role.roleId)}
                            >
                              <MessageSquare size={13} aria-hidden="true" />
                              开始对话
                            </button>
                          ) : null}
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

      {dialog !== null ? (
        <NewAgentDialog
          template={dialog.template ?? null}
          configs={configs}
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={runtimeStatuses}
          {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
          resources={resources}
          discovery={discovery}
          discoveryLoading={discoveryLoading}
          discoveryError={discoveryError}
          credentials={credentials}
          onClose={closeDialog}
          onCreated={(role, options) => {
            clearCreateAgentSession();
            setDialog(null);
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
          {...(onReloadResources === undefined ? {} : { onReloadResources })}
        />
      ) : null}

      <StudioContextMenu
        open={roleMenu !== null}
        anchor={roleMenu?.anchor ?? null}
        ariaLabel={
          roleMenu !== null
            ? `${roleMenu.role.name || roleMenu.role.roleId} 的智能体操作`
            : '智能体操作'
        }
        items={
          roleMenu === null
            ? []
            : (() => {
                const role = roleMenu.role;
                const items: StudioContextMenuItem[] = [];
                if (!role.archived && onChatWithRole !== undefined) {
                  items.push({
                    key: 'chat-with-role',
                    label: '用此智能体新建对话',
                    icon: <MessageSquare size={13} aria-hidden="true" />,
                    disabled: !role.runnable,
                    note: !role.runnable ? '待补全配置' : undefined,
                    onSelect: () => onChatWithRole(role.roleId)
                  });
                }
                items.push({
                  key: 'edit-role',
                  label: '编辑配置',
                  icon: <SlidersHorizontal size={13} aria-hidden="true" />,
                  onSelect: () => onOpenRole(role.roleId)
                });
                if (!role.archived) {
                  items.push({
                    key: 'duplicate-role',
                    label: '复制智能体',
                    icon: <Copy size={13} aria-hidden="true" />,
                    onSelect: () => openCreate(null, role)
                  });
                  items.push({
                    key: 'archive-role',
                    label: '归档',
                    icon: <Archive size={13} aria-hidden="true" />,
                    danger: true,
                    dividerBefore: true,
                    disabled: busyId === role.roleId,
                    onSelect: () => void archive(role)
                  });
                }
                return items;
              })()
        }
        onClose={() => setRoleMenu(null)}
      />
    </>
  );
}
