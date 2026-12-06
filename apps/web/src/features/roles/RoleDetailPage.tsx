import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  MessageSquare,
  RefreshCw,
  SlidersHorizontal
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
import { isManagedMemoryResource } from './resources/resourceRefs.js';
import { RoleOverview } from './RoleOverview.js';
import { RoleWork } from './RoleWork.js';
import { RoleCapabilities } from './RoleCapabilities.js';
import { RoleSettings } from './RoleSettings.js';
import { formatEffortLabel } from './RuntimeModelSelectors.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  formatRuntimeVersion,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';

type RoleView = 'overview' | 'settings' | 'instructions' | 'skills' | 'mcp' | 'memory' | 'work';

const VIEWS: readonly { readonly key: RoleView; readonly label: string }[] = [
  { key: 'overview', label: '概览' },
  { key: 'settings', label: '运行与模型' },
  { key: 'instructions', label: '系统指令' },
  { key: 'skills', label: 'Skills' },
  { key: 'mcp', label: 'MCP' },
  { key: 'memory', label: '记忆' },
  { key: 'work', label: '工作队列' }
];

function readView(): RoleView {
  const raw = new URLSearchParams(window.location.search).get('view');
  if (raw === 'capabilities') return 'skills';
  return raw === 'work' ||
    raw === 'instructions' ||
    raw === 'skills' ||
    raw === 'mcp' ||
    raw === 'memory' ||
    raw === 'settings'
    ? raw
    : 'overview';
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
  readonly onConfigChanged?: (config: RuntimeConfigSummary) => void;
  readonly onOpenConnections?: () => void;
  readonly onOpenMemoryConnections?: () => void;
  readonly onObjectTitle: (title: string) => void;
  readonly launchError?: string | null;
  readonly onDismissLaunchError?: () => void;
}

export function RoleDetailPage({
  roleId,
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
  onConfigChanged,
  onOpenConnections,
  onOpenMemoryConnections,
  onObjectTitle,
  launchError = null,
  onDismissLaunchError
}: RoleDetailPageProps) {
  const [role, setRole] = useState<RoleSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<RoleView>(readView);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const next = await chatApi.getRole(roleId);
      if (requestId !== request.current || next.roleId !== roleId) return null;
      setRole(next);
      onObjectTitle(next.name || '未命名角色');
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
    setView(readView());
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);

  useEffect(() => {
    const latest = roles.find((candidate) => candidate.roleId === roleId);
    if (!latest || (role !== null && latest.revision <= role.revision)) return;
    setRole(latest);
    onObjectTitle(latest.name || '未命名角色');
  }, [onObjectTitle, role?.revision, roleId, roles]);

  useEffect(() => {
    const sync = () => setView(readView());
    window.addEventListener('popstate', sync);
    window.addEventListener('workbench:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('workbench:navigate', sync);
    };
  }, []);

  const selectView = (next: RoleView) => {
    setView(next);
    const url = new URL(window.location.href);
    if (next === 'overview') url.searchParams.delete('view');
    else url.searchParams.set('view', next);
    window.history.pushState({}, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const roleChats = useMemo(
    () =>
      chats
        .filter((chat) => chat.roleId === roleId)
        .slice()
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    [chats, roleId]
  );

  const changed = useCallback(
    (next: RoleSummary) => {
      setRole(next);
      onRoleChanged(next);
      onObjectTitle(next.name || '未命名角色');
    },
    [onObjectTitle, onRoleChanged]
  );

  const archive = async () => {
    if (!role || archiveBusy) return;
    if (!window.confirm(`归档「${role.name || role.roleId}」？已有聊天和记录会保留，目录默认不再显示。`)) return;
    setArchiveBusy(true);
    setActionError(null);
    try {
      const next = await chatApi.archiveRole(role.roleId, role.revision);
      changed(next);
    } catch (archiveError) {
      setActionError(archiveError instanceof Error ? archiveError.message : String(archiveError));
    } finally {
      setArchiveBusy(false);
    }
  };

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取智能体…" />
      </section>
    );
  }

  if (error || role === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回智能体目录
        </button>
        <ErrorNotice message={error ?? '找不到这个智能体。'} onRetry={() => void load()} retryLabel="重新读取" />
      </section>
    );
  }

  const roleConfig = configs.find((config) => config.runtimeConfigId === role.runtimeConfigId);
  const roleRuntime = runtimes.find((runtime) => runtime.runtimeId === roleConfig?.runtimeId);
  const effectiveModel = role.model ?? roleConfig?.model ?? roleConfig?.nativeDefaults?.model;
  const effectiveThinking =
    role.thinking?.variant ??
    roleConfig?.thinking?.variant ??
    roleConfig?.nativeDefaults?.thinking?.variant;
  const resourcesCapability = roleRuntime?.capabilities.resources;
  const resourcesUnavailableReason =
    resourcesCapability?.status === 'unsupported'
      ? resourcesCapability.reasonCode?.endsWith('_version_unsupported')
        ? '所选 Runtime 版本不支持当前适配器的 Skill、MCP 或记忆资源绑定；请升级或选择另一个安装。'
        : `${roleRuntime?.kind ?? '该'} 适配器未实现 Skill、MCP 或记忆资源绑定。`
      : undefined;
  const mcpCredentialsRefused =
    resourcesCapability?.status === 'supported' &&
    resourcesCapability.constraints?.mcpServerCredentialsRefused === true;
  const skillUnavailableReason =
    resourcesUnavailableReason ??
    (mcpCredentialsRefused
      ? '当前 Runtime（如 Antigravity）暂不支持工作台会话级按需 Skill 投递；可切换至 OpenCode / Codex / Claude Code / Pi 使用 Skill 挂载，或将规则直接写入「系统指令」。'
      : undefined);
  const mcpInfoNotice =
    resourcesUnavailableReason === undefined && mcpCredentialsRefused
      ? '当前 Runtime 不支持携带环境变量或请求头凭据的会话级 MCP；无凭据的本地 stdio / HTTP MCP 仍可正常使用。'
      : undefined;

  const resourceById = new Map(resources.map((item) => [item.resourceId, item]));
  let skillsCount = 0;
  let mcpCount = 0;
  let memoryCount = 0;
  for (const ref of role.resources) {
    const res = resourceById.get(ref.resourceId);
    if (res === undefined) continue;
    if (isManagedMemoryResource(res)) {
      memoryCount += 1;
    } else if (res.kind === 'skill') {
      skillsCount += 1;
    } else if (res.kind === 'mcp') {
      mcpCount += 1;
    }
  }
  const countByView: Partial<Readonly<Record<RoleView, number>>> = {
    skills: skillsCount,
    mcp: mcpCount,
    memory: memoryCount
  };

  return (
    <section className="config-page role-detail" aria-labelledby="role-title">
      <div className="config-breadcrumb">
        <button type="button" className="config-link" onClick={onBack}>
          智能体
        </button>
        <span aria-hidden="true">/</span>
        <span title={role.name}>{role.name || '未命名智能体'}</span>
      </div>

      {launchError ? (
        <div className="config-notice config-notice--attention role-launch-error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{launchError}</span>
          {onDismissLaunchError ? (
            <button
              type="button"
              className="quiet-button"
              onClick={onDismissLaunchError}
            >
              关闭
            </button>
          ) : null}
        </div>
      ) : null}

      <header className="role-detail-header">
        <span className="role-detail-avatar" aria-hidden="true">
          {role.name.trim().charAt(0) || '?'}
        </span>

        <div className="role-detail-identity">
          <div className="role-detail-titleline">
            <h1 id="role-title">{role.name || '未命名智能体'}</h1>
            {role.archived ? (
              <StatusBadge tone="neutral">已归档</StatusBadge>
            ) : role.runnable ? (
              <span className="role-status-text">已就绪</span>
            ) : (
              <StatusBadge tone="attention">待补全配置</StatusBadge>
            )}
          </div>
          {role.description ? (
            <p className="role-detail-desc">{role.description}</p>
          ) : null}
          <div className="role-detail-config-strip" aria-label="生效配置">
            {roleRuntime ? (
              <span className="role-detail-config-strip__item">
                <RuntimeBrandIcon kind={roleRuntime.kind} brand={roleRuntime.brand} size={14} />
                <strong>{runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)}</strong>
                <span className="role-detail-config-strip__ver tabular-nums">
                  {formatRuntimeVersion(roleRuntime.version)}
                </span>
              </span>
            ) : (
              <span className="role-detail-config-strip__item role-detail-config-strip__muted">
                未绑定 Runtime
              </span>
            )}
            <span className="role-detail-config-strip__sep" aria-hidden="true">·</span>
            <span className="role-detail-config-strip__item role-detail-config-strip__mono">
              {effectiveModel
                ? `${effectiveModel.providerId} / ${effectiveModel.modelId}`
                : '未设置模型'}
            </span>
            {effectiveThinking ? (
              <>
                <span className="role-detail-config-strip__sep" aria-hidden="true">·</span>
                <span className="role-detail-config-strip__item">
                  思考：{formatEffortLabel(effectiveThinking)}
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="role-detail-actions">
          <button
            type="button"
            className={view === 'overview' ? 'primary-button' : 'quiet-button'}
            disabled={role.archived}
            onClick={() => onChatWithRole(role.roleId)}
          >
            <MessageSquare size={14} aria-hidden="true" />
            开始对话
          </button>
          <button
            type="button"
            className="quiet-button"
            onClick={() => selectView('settings')}
            hidden={view === 'settings'}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            编辑设置
          </button>
          <RowMenu
            label={role.name || role.roleId}
            items={[
              {
                label: '刷新',
                icon: <RefreshCw size={13} aria-hidden="true" />,
                disabled: loading,
                onSelect: () => void load()
              },
              ...(role.archived
                ? []
                : [
                    {
                      label: archiveBusy ? '正在归档…' : '归档',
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

      <nav className="config-subtabs" aria-label="智能体视图">
        {VIEWS.map((item) => {
          const active = view === item.key;
          const badgeCount = countByView[item.key];
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => selectView(item.key)}
            >
              <span>{item.label}</span>
              {badgeCount !== undefined ? (
                <small className="config-subtab-count tabular-nums">{badgeCount}</small>
              ) : null}
            </button>
          );
        })}
      </nav>

      {actionError ? <ErrorNotice message={actionError} /> : null}

      {view === 'overview' ? (
        <RoleOverview
          role={role}
          configs={configs}
          runtimes={runtimes}
          chats={roleChats}
          onOpenChat={onOpenChat}
          onStartChat={() => onChatWithRole(role.roleId)}
          onEditSettings={() => selectView('settings')}
        />
      ) : view === 'work' ? (
        <RoleWork role={role} chats={roleChats} onOpenChat={onOpenChat} />
      ) : view === 'instructions' || view === 'skills' || view === 'mcp' || view === 'memory' ? (
        <RoleCapabilities
          role={role}
          resources={resources}
          resourcesError={resourcesError}
          {...(onReloadResources === undefined ? {} : { onReloadResources })}
          credentials={credentials}
          credentialsLoading={credentialsLoading}
          credentialsError={credentialsError}
          onChanged={changed}
          onReload={load}
          view={view}
          {...(onOpenMemoryConnections === undefined ? {} : { onOpenMemoryConnections })}
          {...(view === 'skills' && skillUnavailableReason !== undefined
            ? { resourcesUnavailableReason: skillUnavailableReason }
            : resourcesUnavailableReason !== undefined
              ? { resourcesUnavailableReason }
              : {})}
          {...(view === 'mcp' && mcpInfoNotice !== undefined ? { mcpNotice: mcpInfoNotice } : {})}
        />
      ) : (
        <RoleSettings
          role={role}
          roles={roles}
          configs={configs}
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={runtimeStatuses}
          {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
          credentials={credentials}
          credentialsLoading={credentialsLoading}
          credentialsError={credentialsError}
          onChanged={changed}
          {...(onConfigChanged === undefined ? {} : { onConfigChanged })}
          {...(onOpenConnections === undefined ? {} : { onOpenConnections })}
        />
      )}
    </section>
  );
}
