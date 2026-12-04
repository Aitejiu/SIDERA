import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Bot,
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
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { RoleOverview } from './RoleOverview.js';
import { RoleWork } from './RoleWork.js';
import { RoleCapabilities } from './RoleCapabilities.js';
import { RoleSettings } from './RoleSettings.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  classifyInstallationOrigin,
  formatRuntimeVersion,
  runtimeDisplayName,
  summarizeRuntimeCapabilities
} from '../runtimes/runtimeCatalog.js';

type RoleView = 'overview' | 'work' | 'instructions' | 'capabilities' | 'settings';
const VIEWS: readonly { readonly key: RoleView; readonly label: string }[] = [
  { key: 'overview', label: '近期活动' },
  { key: 'settings', label: '运行与模型' },
  { key: 'instructions', label: '系统指令' },
  { key: 'capabilities', label: '能力挂载' }
];

function readView(): RoleView {
  const raw = new URLSearchParams(window.location.search).get('view');
  return raw === 'work' ||
    raw === 'instructions' ||
    raw === 'capabilities' ||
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
}

export function RoleDetailPage({
  roleId,
  configs,
  roles,
  runtimes,
  runtimePreferences = {},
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
  onObjectTitle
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
        <LoadingState label="正在读取角色…" />
      </section>
    );
  }

  if (error || role === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回角色目录
        </button>
        <ErrorNotice message={error ?? '找不到这个角色。'} onRetry={() => void load()} retryLabel="重新读取" />
      </section>
    );
  }
  const roleConfig = configs.find((config) => config.runtimeConfigId === role.runtimeConfigId);
  const roleRuntime = runtimes.find((runtime) => runtime.runtimeId === roleConfig?.runtimeId);
  const resourcesCapability = roleRuntime?.capabilities.resources;
  const resourcesUnavailableReason =
    resourcesCapability?.status === 'unsupported'
      ? resourcesCapability.reasonCode?.endsWith('_version_unsupported')
        ? '所选 Runtime 版本不支持当前适配器的 Skill、MCP 或记忆资源绑定；请升级或选择另一个安装。'
        : `${roleRuntime?.kind ?? '该'} 适配器未实现 Skill、MCP 或记忆资源绑定。`
      : undefined;

  return (
    <section className="config-page role-detail" aria-labelledby="role-title">
      <div className="config-breadcrumb">
        <button type="button" className="config-link" onClick={onBack}>
          智能体
        </button>
        <span aria-hidden="true">/</span>
        <span title={role.name}>{role.name || '未命名角色'}</span>
      </div>

      <header className="config-detail-header">
        <span className="config-detail-avatar" aria-hidden="true">
          {role.name.trim().charAt(0) || '?'}
        </span>
        <div className="config-detail-identity">
          <div className="config-detail-titleline">
            <h1 id="role-title">{role.name || '未命名角色'}</h1>
            <StatusBadge tone={role.archived ? 'neutral' : role.runnable ? 'complete' : 'attention'}>
              {role.archived ? '已归档' : role.runnable ? '配置完整' : '待补配置'}
            </StatusBadge>
          </div>
          <p>{role.description || '未提供角色说明'}</p>
          <div className="config-detail-meta">
            <span>
              <Bot size={13} aria-hidden="true" />
              {role.model ? `${role.model.providerId} / ${role.model.modelId}` : '模型跟随运行配置'}
            </span>
            {roleRuntime ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <RuntimeBrandIcon kind={roleRuntime.kind} brand={roleRuntime.brand} size={13} />
                {runtimeDisplayName(roleRuntime.kind, roleRuntime.brand)} ·{' '}
                {formatRuntimeVersion(roleRuntime.version)} ·{' '}
                {classifyInstallationOrigin(roleRuntime.executablePath).label}
              </span>
            ) : null}
            <span>
              <SlidersHorizontal size={13} aria-hidden="true" />
              {configs.find((config) => config.runtimeConfigId === role.runtimeConfigId)?.name ||
                '未关联运行配置'}
            </span>
            <span className="tabular-nums">修订 {role.revision}</span>
            <span className="tabular-nums">更新 {new Date(role.updatedAt).toLocaleString()}</span>
          </div>
          {roleRuntime ? (
            <p className="runtime-capability-strip">
              {summarizeRuntimeCapabilities(roleRuntime)}
            </p>
          ) : null}
        </div>
        <div className="config-detail-actions">
          <button type="button" className="quiet-button" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </button>
          <button type="button" className="primary-button" onClick={() => onChatWithRole(role.roleId)}>
            <MessageSquare size={14} aria-hidden="true" />
            与它聊天
          </button>
          {!role.archived ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => void archive()}
              disabled={archiveBusy}
            >
              <Archive size={14} aria-hidden="true" />
              {archiveBusy ? '正在归档…' : '归档'}
            </button>
          ) : null}
        </div>
      </header>

      <nav className="config-subtabs" aria-label="角色视图">
        {VIEWS.map((item) => {
          const active =
            view === item.key || (item.key === 'overview' && view === 'work');
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => selectView(item.key)}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      {actionError ? <ErrorNotice message={actionError} /> : null}

      {view === 'overview' || view === 'work' ? (
        <div
          className="segmented role-activity-subtabs"
          role="group"
          aria-label="活动视图切换"
          style={{ marginBottom: 14 }}
        >
          <button
            type="button"
            aria-pressed={view === 'overview'}
            onClick={() => selectView('overview')}
          >
            活动概览
          </button>
          <button
            type="button"
            aria-pressed={view === 'work'}
            onClick={() => selectView('work')}
          >
            工作队列与审批
          </button>
        </div>
      ) : null}

      {view === 'overview' ? (
        <RoleOverview role={role} configs={configs} runtimes={runtimes} chats={roleChats} onOpenChat={onOpenChat} />
      ) : view === 'work' ? (
        <RoleWork role={role} chats={roleChats} onOpenChat={onOpenChat} />
      ) : view === 'instructions' || view === 'capabilities' ? (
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
          initialView={view === 'capabilities' ? 'skills' : 'instructions'}
          {...(onOpenMemoryConnections === undefined ? {} : { onOpenMemoryConnections })}
          {...(resourcesUnavailableReason === undefined
            ? {}
            : { resourcesUnavailableReason })}
        />
      ) : (
        <RoleSettings
          role={role}
          roles={roles}
          configs={configs}
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          credentials={credentials}
          onChanged={changed}
          {...(onConfigChanged === undefined ? {} : { onConfigChanged })}
          {...(onOpenConnections === undefined ? {} : { onOpenConnections })}
        />
      )}
    </section>
  );
}
