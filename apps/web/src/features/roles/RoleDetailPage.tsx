import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Copy,
  MessageSquare,
  RefreshCw
} from 'lucide-react';

import type {
  ChatSummary,
  CredentialSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { RowMenu } from '../config/RowMenu.js';
import { ActorAvatar, AvatarPickerPopover } from './ActorAvatar.js';
import { NewAgentDialog, type RoleCreatedOptions } from './NewAgentDialog.js';
import { RoleGeneralTab } from './RoleGeneralTab.js';
import { RoleInstructionsTab } from './RoleInstructionsTab.js';
import { RoleMcpTab } from './RoleMcpTab.js';
import { RoleSkillsTab } from './RoleSkillsTab.js';
import { useRoleAutoSaveQueue } from './useRoleAutoSaveQueue.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import { isManagedMemoryResource } from './resources/resourceRefs.js';

export type RoleView = 'general' | 'instructions' | 'skills' | 'mcp';

const VIEWS: readonly { readonly key: RoleView; readonly label: string }[] = [
  { key: 'general', label: '通用与模型' },
  { key: 'instructions', label: '角色指令' },
  { key: 'skills', label: '技能' },
  { key: 'mcp', label: 'MCP 服务' }
];

function readView(): RoleView {
  const raw = new URLSearchParams(window.location.search).get('view');
  if (raw === 'instructions' || raw === 'skills' || raw === 'mcp') return raw;
  if (raw === 'capabilities') return 'skills';
  if (raw === 'memory') return 'mcp';
  return 'general';
}

interface RoleDetailPageProps {
  readonly roleId: string;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly roles: readonly RoleSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
  readonly resources: readonly ResourceSummary[];
  readonly resourcesError: string | null;
  readonly onReloadResources?: () => void;
  readonly chats: readonly ChatSummary[];
  readonly onBack: () => void;
  readonly onOpenChat: (chatId: string) => void;
  readonly onChatWithRole: (roleId: string) => void;
  readonly onRoleChanged: (role: RoleSummary) => void;
  readonly onRoleCreated?: (role: RoleSummary, options?: RoleCreatedOptions) => void;
  readonly onConfigChanged?: (config: RuntimeConfigSummary) => void;
  readonly onOpenConnections?: () => void;
  readonly onOpenMemoryConnections?: () => void;
  readonly onOpenSkills?: () => void;
  readonly onRolesChanged?: () => void;
  readonly onObjectTitle: (title: string) => void;
  readonly launchError?: string | null;
  readonly onDismissLaunchError?: () => void;
}

export function RoleDetailPage(props: RoleDetailPageProps) {
  const { roleId, onBack, onObjectTitle, onRoleChanged } = props;
  const [role, setRole] = useState<RoleSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const next = await chatApi.getRole(roleId);
      if (requestId !== request.current || next.roleId !== roleId) return null;
      setRole(next);
      onObjectTitle(next.name || '未命名智能体');
      return next;
    } catch (loadError) {
      if (requestId !== request.current) return null;
      setRole(null);
      setError(loadError instanceof Error ? loadError.message : String(loadError));
      return null;
    } finally {
      if (requestId === request.current) setLoading(false);
    }
  }, [onObjectTitle, roleId]);

  useEffect(() => {
    setRole(null);
    setError(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);

  useEffect(() => {
    const latest = props.roles.find((candidate) => candidate.roleId === roleId);
    if (latest === undefined) return;
    setRole((current) =>
      current === null || latest.revision > current.revision ? latest : current
    );
    if (latest.name.trim() !== '') onObjectTitle(latest.name);
  }, [onObjectTitle, props.roles, roleId]);

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取智能体…" />
      </section>
    );
  }

  if (error !== null || role === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回智能体目录
        </button>
        <ErrorNotice
          message={error ?? '找不到这个智能体。'}
          onRetry={() => void load()}
          retryLabel="重新读取"
        />
      </section>
    );
  }

  return (
    <RoleDetailLoaded
      {...props}
      role={role}
      onReload={load}
      onRoleChanged={(next) => {
        setRole(next);
        onRoleChanged(next);
      }}
    />
  );
}

interface RoleDetailLoadedProps extends Omit<RoleDetailPageProps, 'roleId'> {
  readonly role: RoleSummary;
  readonly onReload: () => Promise<RoleSummary | null>;
}

function RoleDetailLoaded({
  role: loadedRole,
  configs,
  roles,
  runtimes,
  runtimePreferences = {},
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  resources,
  resourcesError,
  onReloadResources,
  chats,
  onBack,
  onOpenChat,
  onChatWithRole,
  onRoleChanged,
  onRoleCreated,
  onConfigChanged,
  onOpenConnections,
  onOpenMemoryConnections,
  onOpenSkills,
  onRolesChanged,
  onObjectTitle,
  launchError = null,
  onDismissLaunchError,
  onReload
}: RoleDetailLoadedProps) {
  const [view, setView] = useState<RoleView>(readView);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [duplicateOpen, setDuplicateOpen] = useState(false);

  const queue = useRoleAutoSaveQueue({
    role: loadedRole,
    configs,
    runtimes,
    runtimeStatuses,
    onRoleChanged,
    ...(onConfigChanged === undefined ? {} : { onConfigChanged }),
    ...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })
  });
  const role = queue.role;

  useEffect(() => {
    onObjectTitle(role.name || '未命名智能体');
  }, [onObjectTitle, role.name]);

  useEffect(() => {
    if (
      loadedRole.roleId === role.roleId &&
      loadedRole.revision > role.revision &&
      queue.status !== 'saving'
    ) {
      queue.adoptRole(loadedRole);
    }
    // The parent only advances after an ACK or an explicit external refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedRole.revision]);

  useEffect(() => {
    const sync = () => setView(readView());
    window.addEventListener('popstate', sync);
    window.addEventListener('sidera:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('sidera:navigate', sync);
    };
  }, []);

  const selectView = (next: RoleView) => {
    setView(next);
    const url = new URL(window.location.href);
    if (next === 'general') url.searchParams.delete('view');
    else url.searchParams.set('view', next);
    window.history.pushState({}, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const roleConfig = configs.find((config) => config.runtimeConfigId === role.runtimeConfigId);
  const roleRuntime = runtimes.find((runtime) => runtime.runtimeId === roleConfig?.runtimeId);
  const roleChats = useMemo(
    () =>
      chats
        .filter((chat) => chat.roleId === role.roleId)
        .slice()
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    [chats, role.roleId]
  );

  const resourceById = new Map(resources.map((item) => [item.resourceId, item]));
  let skillsCount = 0;
  let mcpCount = 0;
  for (const ref of role.resources) {
    const resource = resourceById.get(ref.resourceId);
    if (resource === undefined) continue;
    if (isManagedMemoryResource(resource)) mcpCount += 1;
    else if (resource.kind === 'skill') skillsCount += 1;
    else if (resource.kind === 'mcp') mcpCount += 1;
  }
  const countByView: Partial<Readonly<Record<RoleView, number>>> = {
    skills: skillsCount,
    mcp: mcpCount
  };

  const startChat = async () => {
    const latest = await queue.flush();
    if (latest === null) return;
    onChatWithRole(latest.roleId);
  };

  const archive = async () => {
    if (archiveBusy) return;
    if (!window.confirm(`归档「${role.name || role.roleId}」？已有聊天和记录会保留，目录默认不再显示。`)) {
      return;
    }
    setArchiveBusy(true);
    setActionError(null);
    try {
      const latest = await queue.flush();
      if (latest === null) return;
      const next = await chatApi.archiveRole(latest.roleId, latest.revision);
      queue.adoptRole(next);
      onRoleChanged(next);
    } catch (archiveError) {
      setActionError(
        archiveError instanceof Error ? archiveError.message : String(archiveError)
      );
    } finally {
      setArchiveBusy(false);
    }
  };

  const saveLabel =
    queue.status === 'saving'
      ? '正在保存…'
      : queue.status === 'error'
        ? '保存失败'
        : queue.status === 'saved'
          ? '✓ 已保存'
          : '';

  return (
    <section className="config-page role-detail" aria-labelledby="role-title">
      {launchError ? (
        <div className="config-notice config-notice--attention role-launch-error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{launchError}</span>
          {onDismissLaunchError ? (
            <button type="button" className="quiet-button" onClick={onDismissLaunchError}>
              关闭
            </button>
          ) : null}
        </div>
      ) : null}

      <header className="role-detail-header">
        <button type="button" className="config-back role-detail-back" onClick={onBack}>
          <ArrowLeft size={15} aria-hidden="true" />
          智能体
        </button>

        <AvatarPickerPopover
          name={role.name}
          {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
          onChange={(avatar) => {
            queue.patch({ avatar }, { immediate: true });
          }}
        />

        <div className="role-detail-identity">
          <div className="role-detail-titleline">
            <h1 id="role-title">{role.name || '未命名智能体'}</h1>
            {role.archived ? (
              <StatusBadge tone="neutral">已归档</StatusBadge>
            ) : role.runnable ? (
              <StatusBadge tone="complete">就绪</StatusBadge>
            ) : (
              <StatusBadge tone="attention">待补全</StatusBadge>
            )}
          </div>
          <div className="role-detail-runtime">
            {roleRuntime ? (
              <>
                <RuntimeBrandIcon kind={roleRuntime.kind} brand={roleRuntime.brand} size={14} />
                <span>{runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)}</span>
              </>
            ) : (
              <span className="config-muted">未绑定运行环境</span>
            )}
          </div>
        </div>

        <div className="role-detail-actions">
          <span
            className={`role-save-state role-save-state--${queue.status}`}
            role="status"
            aria-live="polite"
          >
            {queue.status === 'error' && queue.errorMessage !== null ? (
              <button
                type="button"
                className="role-save-state__retry"
                onClick={() => queue.retry()}
                title={queue.errorMessage}
              >
                保存失败 · 点击重试
              </button>
            ) : (
              saveLabel
            )}
          </span>
          <button
            type="button"
            className="primary-button"
            disabled={role.archived}
            onClick={() => void startChat()}
          >
            <MessageSquare size={14} aria-hidden="true" />
            开始对话
          </button>
          <RowMenu
            label={role.name || role.roleId}
            items={[
              {
                label: '复制智能体',
                icon: <Copy size={13} aria-hidden="true" />,
                onSelect: () => setDuplicateOpen(true)
              },
              {
                label: '刷新',
                icon: <RefreshCw size={13} aria-hidden="true" />,
                disabled: archiveBusy,
                onSelect: () => void onReload()
              },
              ...(role.archived
                ? []
                : [
                    {
                      label: archiveBusy ? '正在归档…' : '归档智能体',
                      icon: <Archive size={13} aria-hidden="true" />,
                      danger: true,
                      disabled: archiveBusy,
                      onSelect: () => void archive()
                    }
                  ])
            ]}
          />
        </div>
      </header>

      <nav className="role-tabs" role="tablist" aria-label="智能体配置">
        {VIEWS.map((item) => {
          const active = view === item.key;
          const badgeCount = countByView[item.key];
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={active}
              aria-current={active ? 'page' : undefined}
              onClick={() => selectView(item.key)}
            >
              {item.label}
              {badgeCount !== undefined ? (
                <small className="role-tab-count tabular-nums">{badgeCount}</small>
              ) : null}
            </button>
          );
        })}
      </nav>

      {actionError ? <ErrorNotice message={actionError} /> : null}
      {queue.status === 'error' && queue.errorMessage !== null ? (
        <div className="role-save-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{queue.errorMessage}</span>
          <button type="button" className="quiet-button" onClick={() => queue.retry()}>
            重试
          </button>
        </div>
      ) : null}

      {view === 'general' ? (
        <RoleGeneralTab
          role={role}
          configs={configs}
          runtimes={runtimes}
          runtimeStatuses={runtimeStatuses}
          chats={roleChats}
          resources={resources}
          {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
          patch={(fields, options) => queue.patch(fields, options)}
          switchRoleRuntime={queue.switchRoleRuntime}
          flush={queue.flush}
          onOpenChat={onOpenChat}
          onChatWithRole={onChatWithRole}
        />
      ) : view === 'instructions' ? (
        <RoleInstructionsTab
          role={role}
          patch={(fields) => queue.patch(fields)}
          flush={queue.flush}
        />
      ) : view === 'skills' ? (
        <RoleSkillsTab
          role={role}
          roles={roles}
          {...(roleRuntime === undefined ? {} : { runtime: roleRuntime })}
          resources={resources}
          resourcesError={resourcesError}
          {...(onReloadResources === undefined ? {} : { onReloadResources })}
          onRoleChanged={(next) => {
            queue.adoptRole(next);
            onRoleChanged(next);
          }}
          {...(onOpenSkills === undefined ? {} : { onOpenSkillsPage: onOpenSkills })}
          {...(onRolesChanged === undefined ? {} : { onRolesChanged })}
          setResourceEnabled={queue.setResourceEnabled}
        />
      ) : (
        <RoleMcpTab
          role={role}
          roles={roles}
          {...(roleRuntime === undefined ? {} : { runtime: roleRuntime })}
          resources={resources}
          resourcesError={resourcesError}
          credentials={credentials}
          credentialsLoading={credentialsLoading}
          credentialsError={credentialsError}
          {...(onReloadResources === undefined ? {} : { onReloadResources })}
          {...(onOpenConnections === undefined ? {} : { onOpenConnections })}
          {...(onOpenMemoryConnections === undefined ? {} : { onOpenMemoryConnections })}
          setResourceEnabled={queue.setResourceEnabled}
        />
      )}

      {duplicateOpen ? (
        <NewAgentDialog
          template={role}
          configs={configs}
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={runtimeStatuses}
          {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
          resources={resources}
          discovery={null}
          discoveryLoading={false}
          discoveryError={null}
          credentials={credentials}
          onClose={() => setDuplicateOpen(false)}
          onCreated={(created, options) => {
            setDuplicateOpen(false);
            if (onRoleCreated !== undefined) {
              onRoleCreated(created, options);
              return;
            }
            if (options?.config !== undefined) onConfigChanged?.(options.config);
            onRoleChanged(created);
            if (options?.startChat === true) onChatWithRole(created.roleId);
          }}
          onRefreshDiscovery={() => undefined}
          onRuntimeRegistered={() => undefined}
          onOpenConnections={onOpenConnections ?? (() => undefined)}
          onOpenRuntimes={() => undefined}
        />
      ) : null}
    </section>
  );
}
