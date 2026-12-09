import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Brain, Edit3, Plus, Search, Zap } from 'lucide-react';

import type {
  CredentialSummary,
  McpDefinition,
  McpProbeResult,
  MemoryConnectionSummary,
  ResourceRef,
  ResourceSummary,
  RoleSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, SettingsCard, StatusBadge } from '../config/layout.js';
import { isManageable, isManagedMemoryResource } from './resources/resourceRefs.js';
import { McpServerDialog } from './McpServerDialog.js';
import { MemoryItemsDialog } from '../connections/MemoryItemsDialog.js';

interface ProbeState {
  readonly busy: boolean;
  readonly result?: McpProbeResult;
}

interface RoleMcpTabProps {
  readonly role: RoleSummary;
  readonly roles?: readonly RoleSummary[];
  readonly runtime?: RuntimeInstallation;
  readonly resources: readonly ResourceSummary[];
  readonly resourcesError: string | null;
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
  readonly onReloadResources?: () => void;
  readonly onOpenConnections?: () => void;
  readonly onOpenMemoryConnections?: () => void;
  readonly setResourceEnabled: (ref: ResourceRef, enabled: boolean) => void;
}

function transportOf(resource: ResourceSummary): 'stdio' | 'http' | null {
  const pkg = resource.package;
  if (pkg !== undefined && 'transport' in pkg) return pkg.transport;
  const configured = resource.configuration.transport;
  return configured === 'stdio' || configured === 'http' ? configured : null;
}

function definitionSummary(definition: McpDefinition | undefined): string {
  if (definition === undefined) return '定义未读取';
  if (definition.transport === 'stdio') return definition.command.join(' ');
  return definition.url;
}

export function RoleMcpTab({
  role,
  roles = [],
  runtime,
  resources,
  resourcesError,
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  onReloadResources,
  onOpenConnections,
  onOpenMemoryConnections,
  setResourceEnabled
}: RoleMcpTabProps) {
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<{ readonly resource?: ResourceSummary } | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<ReadonlyMap<string, McpDefinition>>(new Map());
  const [probes, setProbes] = useState<ReadonlyMap<string, ProbeState>>(new Map());
  const [memoryConnections, setMemoryConnections] = useState<
    readonly MemoryConnectionSummary[]
  >([]);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [viewingMemory, setViewingMemory] = useState<MemoryConnectionSummary | null>(null);

  const resourcesCap = runtime?.capabilities.resources;
  const credentialsRefused =
    resourcesCap?.status === 'supported' &&
    resourcesCap.constraints?.mcpServerCredentialsRefused === true;
  const unavailableReason =
    resourcesCap?.status !== 'supported'
      ? `${runtime?.kind ?? '当前'} 适配器未实现托管 MCP；仍可查看定义并切换运行环境后再挂载。`
      : undefined;

  const mcpResources = useMemo(
    () =>
      resources
        .filter(
          (resource) =>
            isManageable(resource, 'mcp', role.roleId) &&
            !isManagedMemoryResource(resource)
        )
        .sort((left, right) => {
          const leftBound = role.resources.some((ref) => ref.resourceId === left.resourceId);
          const rightBound = role.resources.some((ref) => ref.resourceId === right.resourceId);
          if (leftBound !== rightBound) return leftBound ? -1 : 1;
          return left.name.localeCompare(right.name);
        }),
    [resources, role.resources, role.roleId]
  );

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (query === '') return mcpResources;
    return mcpResources.filter((resource) =>
      `${resource.name} ${resource.description}`.toLowerCase().includes(query)
    );
  }, [mcpResources, search]);

  useEffect(() => {
    let active = true;
    const summaryKey = (resource: ResourceSummary): string =>
      `${resource.resourceId}:${resource.revision}`;
    const missing = mcpResources.filter(
      (resource) =>
        !summaries.has(summaryKey(resource)) && !resource.missing.includes('body')
    );
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (resource) => {
        try {
          const roleId =
            resource.ownership?.kind === 'role' ? resource.ownership.roleId : undefined;
          const read = await chatApi.getMcpDefinition(resource.resourceId, resource.revision, roleId);
          return [summaryKey(resource), read.definition] as const;
        } catch {
          return null;
        }
      })
    ).then((entries) => {
      if (!active) return;
      setSummaries((current) => {
        const next = new Map(current);
        for (const entry of entries) if (entry !== null) next.set(entry[0], entry[1]);
        return next;
      });
    });
    return () => {
      active = false;
    };
    // Reading once per resource revision is enough to render the summary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcpResources]);

  useEffect(() => {
    let active = true;
    void chatApi
      .listMemoryConnections(true)
      .then((rows) => {
        if (active) setMemoryConnections(rows);
      })
      .catch((error) => {
        if (active) {
          setMemoryError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const boundByResource = new Map<string, ResourceRef>();
  for (const ref of role.resources) boundByResource.set(ref.resourceId, ref);
  const visibleMemoryConnections = memoryConnections.filter((connection) => {
    if (boundByResource.has(connection.connectionId)) return true;
    if (connection.archived) return false;
    return (
      connection.ownership.kind === 'shared' ||
      connection.ownership.roleId === role.roleId
    );
  });

  const probe = async (resource: ResourceSummary) => {
    if (probes.get(resource.resourceId)?.busy === true) return;
    setProbes((current) => {
      const next = new Map(current);
      next.set(resource.resourceId, { busy: true });
      return next;
    });
    try {
      const result = await chatApi.probeMcp({
        resourceId: resource.resourceId,
        revision: resource.revision,
        timeoutMs: 12_000
      });
      setProbes((current) => {
        const next = new Map(current);
        next.set(resource.resourceId, { busy: false, result });
        return next;
      });
    } catch (error) {
      setProbes((current) => {
        const next = new Map(current);
        next.set(resource.resourceId, {
          busy: false,
          result: {
            ok: false,
            transport: transportOf(resource) ?? 'stdio',
            latencyMs: 0,
            tools: [],
            error: {
              code: 'probe_failed',
              message: error instanceof Error ? error.message : String(error)
            }
          }
        });
        return next;
      });
    }
  };

  return (
    <div className="role-tab role-mcp">
      {unavailableReason ? (
        <div className="config-notice config-notice--attention" role="status">
          <span>{unavailableReason}</span>
        </div>
      ) : credentialsRefused ? (
        <div className="config-notice" role="status">
          <span>
            当前运行环境不支持携带环境变量或请求头凭据的会话级 MCP；无凭据的本地 stdio / HTTP MCP
            仍可正常使用。
          </span>
        </div>
      ) : null}

      <div className="role-tab__toolbar">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索 MCP 服务"
            placeholder="搜索 MCP 服务…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        {onOpenMemoryConnections !== undefined ? (
          <button
            type="button"
            className="quiet-button"
            onClick={onOpenMemoryConnections}
          >
            <Brain size={14} aria-hidden="true" />
            记忆连接
          </button>
        ) : null}
        <button
          type="button"
          className="primary-button"
          onClick={() => setDialog({})}
          disabled={unavailableReason !== undefined}
        >
          <Plus size={14} aria-hidden="true" />
          添加 MCP 服务
        </button>
      </div>

      {syncWarning !== null ? (
        <div className="config-notice config-notice--attention" role="status">
          <span>{syncWarning}</span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => setSyncWarning(null)}
          >
            关闭
          </button>
        </div>
      ) : null}

      {resourcesError ? (
        <ErrorNotice
          message={`资源元数据不可用：${resourcesError}`}
          {...(onReloadResources === undefined ? {} : { onRetry: onReloadResources })}
        />
      ) : null}
      {credentialsError ? (
        <ErrorNotice message={`凭据元数据不可用：${credentialsError}`} />
      ) : credentialsLoading ? (
        <p className="config-loading" role="status">正在读取 MCP 凭据候选…</p>
      ) : null}

      {visible.length === 0 ? (
        <div className="role-tab__empty" role="status">
          <Zap size={22} strokeWidth={1.4} aria-hidden="true" />
          <strong>{search.trim() === '' ? '还没有 MCP 服务' : '没有匹配的 MCP 服务'}</strong>
          <p>
            {search.trim() === ''
              ? '添加本地或远程 MCP 工具服务，测试连接通过后即可挂载给当前智能体。'
              : `没有服务匹配 “${search.trim()}”。`}
          </p>
          {search.trim() === '' ? (
            <div className="role-tab__empty-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => setDialog({})}
                disabled={unavailableReason !== undefined}
              >
                <Plus size={14} aria-hidden="true" />
                添加第一个 MCP 服务
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <ul className="mcp-switch-list">
          {visible.map((resource) => {
            const bound = boundByResource.get(resource.resourceId);
            const enabled = bound !== undefined;
            const transport = transportOf(resource) ?? 'stdio';
            const probeState = probes.get(resource.resourceId);
            return (
              <li key={resource.resourceId} className="mcp-switch-row">
                <div className="mcp-switch-row__main">
                  <div className="mcp-switch-row__titleline">
                    <span className={`mcp-transport-badge mcp-transport-badge--${transport}`}>
                      {transport.toUpperCase()}
                    </span>
                    <strong>{resource.name}</strong>
                    {resource.missing.includes('body') ? (
                      <StatusBadge tone="attention">缺定义</StatusBadge>
                    ) : null}
                  </div>
                  <span className="mcp-switch-row__summary" title={resource.description}>
                    {definitionSummary(
                      summaries.get(
                        `${resource.resourceId}:${resource.revision}`
                      )
                    )}
                  </span>
                  <div className="mcp-switch-row__actions">
                    <button
                      type="button"
                      className="quiet-button mcp-probe-button"
                      disabled={probeState?.busy === true || unavailableReason !== undefined}
                      onClick={() => void probe(resource)}
                    >
                      <Zap size={13} aria-hidden="true" />
                      {probeState?.busy === true ? '测试中…' : '测试连接'}
                    </button>
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => setDialog({ resource })}
                    >
                      <Edit3 size={13} aria-hidden="true" />
                      编辑
                    </button>
                  </div>
                  {probeState?.result !== undefined ? (
                    <div
                      className={`mcp-probe-inline${
                        probeState.result.ok ? ' is-ok' : ' is-error'
                      }`}
                      role="status"
                    >
                      {probeState.result.ok ? (
                        <>
                          <strong>✓ {probeState.result.tools.length} 个工具可用</strong>
                          <span className="config-subline tabular-nums">
                            {probeState.result.transport.toUpperCase()} · {probeState.result.latencyMs} ms
                          </span>
                          {probeState.result.tools.length > 0 ? (
                            <details>
                              <summary>工具清单</summary>
                              <ul>
                                {probeState.result.tools.map((tool) => (
                                  <li key={tool.name}>
                                    <code>{tool.name}</code>
                                    {tool.description ? <span>{tool.description}</span> : null}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <strong>连接失败</strong>
                          <span className="config-subline">
                            {probeState.result.error?.message ?? '未知错误'}
                          </span>
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  aria-label={`${enabled ? '卸载' : '挂载'} MCP ${resource.name}`}
                  className={`switch${enabled ? ' is-on' : ''}`}
                  disabled={unavailableReason !== undefined}
                  onClick={() =>
                    setResourceEnabled(
                      { resourceId: resource.resourceId, revision: resource.revision },
                      !enabled
                    )
                  }
                >
                  <span className="switch__thumb" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <SettingsCard
        title="记忆连接"
        description="开关立即绑定或解绑，不额外启动后台引擎。"
        actions={
          onOpenMemoryConnections !== undefined ? (
            <button
              type="button"
              className="quiet-button"
              onClick={onOpenMemoryConnections}
            >
              <Brain size={14} aria-hidden="true" />
              管理记忆连接
            </button>
          ) : undefined
        }
      >
        <div className="role-memory-connections">
        {memoryError ? (
          <ErrorNotice message={`记忆连接不可用：${memoryError}`} />
        ) : visibleMemoryConnections.length === 0 ? (
          <p className="config-muted-block">还没有托管记忆连接。</p>
        ) : (
          <ul className="mcp-switch-list">
            {visibleMemoryConnections.map((connection) => {
                const bound = boundByResource.get(connection.connectionId);
                const enabled = bound !== undefined;
                const ready = connection.status === 'ready';
                return (
                  <li key={connection.connectionId} className="mcp-switch-row">
                    <div className="mcp-switch-row__main">
                      <div className="mcp-switch-row__titleline">
                        <Brain size={14} aria-hidden="true" />
                        <strong>{connection.name}</strong>
                        <StatusBadge tone={ready ? 'complete' : 'attention'}>
                          {ready ? '可用' : connection.status === 'archived' ? '已归档' : '待补'}
                        </StatusBadge>
                      </div>
                      <span className="mcp-switch-row__summary">
                        {connection.description || '托管记忆连接'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => setViewingMemory(connection)}
                    >
                      查看记忆
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enabled}
                      aria-label={`${enabled ? '解绑' : '挂载'}记忆 ${connection.name}`}
                      className={`switch${enabled ? ' is-on' : ''}`}
                      disabled={!ready && !enabled}
                      onClick={() =>
                        setResourceEnabled(
                          {
                            resourceId: connection.connectionId,
                            revision: connection.resourceRef.revision
                          },
                          !enabled
                        )
                      }
                    >
                      <span className="switch__thumb" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
          </ul>
        )}
        </div>
      </SettingsCard>

      {onOpenConnections !== undefined ? (
        <button
          type="button"
          className="role-secondary-link role-mcp__connections"
          onClick={onOpenConnections}
        >
          在「连接」页管理全部 MCP 与凭据
          <ArrowRight size={13} aria-hidden="true" />
        </button>
      ) : null}

      {dialog !== null ? (
        <McpServerDialog
          role={role}
          {...(dialog.resource === undefined ? {} : { resource: dialog.resource })}
          credentials={credentials}
          roles={roles}
          onClose={() => setDialog(null)}
          onSaved={(result) => {
            setDialog(null);
            setSyncWarning(result.syncWarning ?? null);
            for (const resource of result.resources) {
              setResourceEnabled(
                { resourceId: resource.resourceId, revision: resource.revision },
                true
              );
            }
            onReloadResources?.();
          }}
        />
      ) : null}
      {viewingMemory !== null ? (
        <MemoryItemsDialog
          connection={viewingMemory}
          onClose={() => setViewingMemory(null)}
          onChanged={() => {
            void chatApi
              .listMemoryConnections(true)
              .then(setMemoryConnections)
              .catch(() => undefined);
          }}
        />
      ) : null}
    </div>
  );
}
