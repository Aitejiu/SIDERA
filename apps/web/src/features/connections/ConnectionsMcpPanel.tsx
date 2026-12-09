import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Edit3, LockKeyhole, Search, Zap } from 'lucide-react';

import type {
  CredentialSummary,
  McpDefinition,
  McpProbeResult,
  ResourceSummary,
  RoleSummary
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import { isManagedMemoryResource } from '../roles/resources/resourceRefs.js';
import { McpServerDialog } from '../roles/McpServerDialog.js';
import { UsedByAgentsPill } from '../roles/UsedByAgentsPill.js';
import {
  AssignResourceToAgentsDialog,
  mountedRolesPhrase,
  rolesMountedOnResources,
  unmountResourcesFromRoles
} from '../roles/AssignResourceToAgentsDialog.js';

interface DefinitionState {
  readonly loading: boolean;
  readonly definition?: McpDefinition;
  readonly error?: string;
}

interface ProbeState {
  readonly busy: boolean;
  readonly result?: McpProbeResult;
}

interface ConnectionsMcpPanelProps {
  readonly resources: readonly ResourceSummary[];
  readonly resourcesError?: string | null;
  readonly credentials: readonly CredentialSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly rolesLoading?: boolean;
  readonly rolesError?: string | null;
  readonly createRequest?: number;
  readonly onReloadResources?: () => void;
  readonly onRolesChanged?: () => void;
}

function definitionKey(resource: ResourceSummary): string {
  return `${resource.resourceId}:${resource.revision}`;
}

function transportOf(
  resource: ResourceSummary,
  definition: McpDefinition | undefined
): 'stdio' | 'http' {
  if (definition !== undefined) return definition.transport;
  return resource.package !== undefined && 'transport' in resource.package
    ? resource.package.transport
    : 'stdio';
}

function summaryOf(definition: McpDefinition | undefined): string | null {
  if (definition === undefined) return null;
  return definition.transport === 'stdio'
    ? definition.command.join(' ')
    : definition.url;
}

function hasControlledSecret(definition: McpDefinition | undefined): boolean {
  if (definition === undefined) return false;
  const values =
    definition.transport === 'stdio'
      ? Object.values(definition.environment ?? {})
      : Object.values(definition.headers ?? {});
  return values.some((value) => value.kind === 'secret');
}

function probeFailure(error: unknown, transport: 'stdio' | 'http'): McpProbeResult {
  return {
    ok: false,
    transport,
    latencyMs: 0,
    tools: [],
    error: {
      code: 'probe_failed',
      message: error instanceof Error ? error.message : String(error)
    }
  };
}

export function ConnectionsMcpPanel({
  resources,
  resourcesError = null,
  credentials,
  roles = [],
  rolesLoading = false,
  rolesError = null,
  createRequest = 0,
  onReloadResources,
  onRolesChanged
}: ConnectionsMcpPanelProps) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [dialog, setDialog] = useState<{ readonly resource?: ResourceSummary } | null>(null);
  const [assignResource, setAssignResource] = useState<ResourceSummary | null>(null);
  const [archiveBusyId, setArchiveBusyId] = useState<string | null>(null);
  const [allBusy, setAllBusy] = useState(false);
  const [probes, setProbes] = useState<ReadonlyMap<string, ProbeState>>(new Map());
  const [definitions, setDefinitions] = useState<ReadonlyMap<string, DefinitionState>>(new Map());
  const definitionsRef = useRef<ReadonlyMap<string, DefinitionState>>(new Map());
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const initialCreateRequest = useRef(createRequest);
  const mountedRef = useRef(true);
  const probeControllers = useRef(new Set<AbortController>());
  const rolesReady = !rolesLoading && rolesError === null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of probeControllers.current) controller.abort();
      probeControllers.current.clear();
    };
  }, []);

  useEffect(() => {
    if (createRequest === initialCreateRequest.current) return;
    initialCreateRequest.current = createRequest;
    if (createRequest > 0) setDialog({});
  }, [createRequest]);

  const allMcp = useMemo(
    () =>
      resources
        .filter(
          (resource) =>
            resource.kind === 'mcp' &&
            !isManagedMemoryResource(resource)
        )
        .sort((left, right) => left.name.localeCompare(right.name)),
    [resources]
  );
  const current = useMemo(() => allMcp.filter((resource) => !resource.archived), [allMcp]);
  const archived = useMemo(() => allMcp.filter((resource) => resource.archived), [allMcp]);
  const scoped = scope === 'archived' ? archived : current;

  useEffect(() => {
    const pending = allMcp.filter((resource) => {
      const existing = definitionsRef.current.get(definitionKey(resource));
      return (
        (existing === undefined || existing.error !== undefined) &&
        resource.package !== undefined &&
        !resource.missing.includes('body')
      );
    });
    if (pending.length === 0) return;
    const loading = new Map(definitionsRef.current);
    for (const resource of pending) {
      loading.set(definitionKey(resource), { loading: true });
    }
    definitionsRef.current = loading;
    setDefinitions(loading);
    for (const resource of pending) {
      const roleId =
        resource.ownership?.kind === 'role' ? resource.ownership.roleId : undefined;
      void chatApi
        .getMcpDefinition(resource.resourceId, resource.revision, roleId)
        .then((read) => {
          const next = new Map(definitionsRef.current);
          next.set(definitionKey(resource), {
            loading: false,
            definition: read.definition
          });
          definitionsRef.current = next;
          setDefinitions(next);
        })
        .catch((error) => {
          const next = new Map(definitionsRef.current);
          next.set(definitionKey(resource), {
            loading: false,
            error: error instanceof Error ? error.message : String(error)
          });
          definitionsRef.current = next;
          setDefinitions(next);
        });
    }
  }, [allMcp]);

  useEffect(() => {
    const allowed = new Set(allMcp.map(definitionKey));
    setProbes((currentProbes) => {
      let changed = false;
      const next = new Map<string, ProbeState>();
      for (const [key, value] of currentProbes) {
        if (allowed.has(key)) next.set(key, value);
        else changed = true;
      }
      return changed ? next : currentProbes;
    });
  }, [allMcp]);

  const query = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      scoped.filter((resource) => {
        if (query === '') return true;
        const definition = definitions.get(definitionKey(resource))?.definition;
        return `${resource.name} ${resource.description} ${summaryOf(definition) ?? ''}`
          .toLowerCase()
          .includes(query);
      }),
    [definitions, query, scoped]
  );

  const setProbe = (key: string, state: ProbeState) => {
    setProbes((currentProbes) => {
      const next = new Map(currentProbes);
      next.set(key, state);
      return next;
    });
  };

  const probe = async (
    resource: ResourceSummary,
    allowWhileAll = false
  ): Promise<void> => {
    if (!mountedRef.current) return;
    if (allBusy && !allowWhileAll) return;
    const key = definitionKey(resource);
    if (probes.get(key)?.busy === true) return;
    const controller = new AbortController();
    probeControllers.current.add(controller);
    setProbe(key, { busy: true });
    const definition = definitions.get(key)?.definition;
    const transport = transportOf(resource, definition);
    try {
      const result = await chatApi.probeMcp(
        {
          resourceId: resource.resourceId,
          revision: resource.revision,
          timeoutMs: 12_000
        },
        controller.signal
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      setProbe(key, { busy: false, result });
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setProbe(key, {
        busy: false,
        result: probeFailure(error, transport)
      });
    } finally {
      probeControllers.current.delete(controller);
    }
  };

  const probeAll = async () => {
    if (allBusy) return;
    setAllBusy(true);
    try {
      for (const resource of visible) {
        if (!mountedRef.current) break;
        if (resource.archived) continue;
        await probe(resource, true);
      }
    } finally {
      if (mountedRef.current) setAllBusy(false);
    }
  };

  const archive = async (resource: ResourceSummary) => {
    if (archiveBusyId !== null) return;
    const mounted = rolesReady ? rolesMountedOnResources([resource.resourceId], roles) : [];
    const mountedNote =
      mounted.length > 0
        ? `该服务当前正被 ${mounted.length} 个智能体（${mountedRolesPhrase(mounted)}）挂载，归档后将自动从这些智能体解除挂载。`
        : '';
    if (
      !window.confirm(
        `归档 MCP 服务「${resource.name || '未命名服务'}」？${mountedNote}历史修订仍可读取。`
      )
    ) {
      return;
    }
    setArchiveBusyId(resource.resourceId);
    setActionError(null);
    let archived = false;
    try {
      await chatApi.archiveResource(resource.resourceId, resource.revision);
      archived = true;
      let unmountWarning: string | null = null;
      if (mounted.length > 0) {
        try {
          await unmountResourcesFromRoles([resource.resourceId], roles);
        } catch (unmountError) {
          unmountWarning =
            unmountError instanceof Error ? unmountError.message : String(unmountError);
        }
      }
      if (unmountWarning !== null) {
        setActionError(`MCP 服务已归档，但自动解除智能体挂载失败：${unmountWarning}`);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (archived) {
        onReloadResources?.();
        onRolesChanged?.();
      }
      setArchiveBusyId(null);
    }
  };

  return (
    <div className="connections-mcp">
      <div className="config-toolbar">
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
        <div className="segmented" role="tablist" aria-label="MCP 服务范围">
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'current'}
            onClick={() => setScope('current')}
          >
            当前 <span>{current.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'archived'}
            onClick={() => setScope('archived')}
          >
            已归档 <span>{archived.length}</span>
          </button>
        </div>
        <button
          type="button"
          className="quiet-button"
          onClick={() => void probeAll()}
          disabled={allBusy || visible.every((resource) => resource.archived)}
        >
          <Zap size={13} aria-hidden="true" />
          {allBusy ? '正在全部测试…' : '全部测试连接'}
        </button>
      </div>

      {resourcesError ? <ErrorNotice message={resourcesError} /> : null}
      {rolesError ? (
        <ErrorNotice message={`智能体列表不可用：${rolesError}`} />
      ) : null}
      {actionError ? <ErrorNotice message={actionError} /> : null}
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

      {visible.length === 0 ? (
        <div className="role-tab__empty" role="status">
          <Zap size={22} strokeWidth={1.4} aria-hidden="true" />
          <strong>{scope === 'archived' ? '还没有已归档 MCP 服务' : '还没有 MCP 服务'}</strong>
          <p>
            {scope === 'archived'
              ? '归档后的服务会出现在这里，仅供查看。'
              : '添加本地或远程 MCP 工具服务，测试连接通过后即可分配给智能体。'}
          </p>
          {scope === 'archived' ? null : (
            <div className="role-tab__empty-actions">
              <button type="button" className="primary-button" onClick={() => setDialog({})}>
                <Zap size={14} aria-hidden="true" />
                添加第一个 MCP 服务
              </button>
            </div>
          )}
        </div>
      ) : (
        <ul className="mcp-service-list" aria-label="MCP 服务列表">
          {visible.map((resource) => {
            const definitionState = definitions.get(definitionKey(resource));
            const definition = definitionState?.definition;
            const transport = transportOf(resource, definition);
            const probeState = probes.get(definitionKey(resource));
            const summary =
              summaryOf(definition) ??
              (definitionState?.loading === true
                ? '正在读取命令或 URL…'
                : definitionState?.error ?? resource.description ?? '没有说明');
            const secret = hasControlledSecret(definition);
            return (
              <li
                key={resource.resourceId}
                className={`mcp-service-row${resource.archived ? ' is-archived' : ''}`}
              >
                <div className="mcp-service-row__main">
                  <div className="mcp-service-row__titleline">
                    <span className={`mcp-transport-badge mcp-transport-badge--${transport}`}>
                      {transport.toUpperCase()}
                    </span>
                    <strong>{resource.name}</strong>
                    {resource.archived ? <StatusBadge tone="neutral">已归档</StatusBadge> : null}
                    {resource.missing.includes('body') ? (
                      <StatusBadge tone="attention">缺定义</StatusBadge>
                    ) : null}
                  </div>
                  <code className="mcp-service-row__summary" title={summary}>
                    {summary}
                  </code>
                  <div className="mcp-service-row__meta">
                    {secret ? (
                      <span className="mcp-controlled-secret">
                        <LockKeyhole size={11} aria-hidden="true" />
                        含受控密钥
                      </span>
                    ) : null}
                    <UsedByAgentsPill
                      resource={resource}
                      roles={roles}
                      {...(resource.archived || !rolesReady
                        ? {}
                        : { onAssign: () => setAssignResource(resource) })}
                    />
                  </div>
                </div>
                {!resource.archived ? (
                  <div className="mcp-service-row__actions">
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={allBusy || probeState?.busy === true}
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
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={archiveBusyId !== null}
                      onClick={() => void archive(resource)}
                    >
                      <Archive size={13} aria-hidden="true" />
                      {archiveBusyId === resource.resourceId ? '正在归档…' : '归档'}
                    </button>
                  </div>
                ) : (
                  <span className="config-muted mcp-service-row__readonly">只读</span>
                )}
                {probeState?.result !== undefined ? (
                  <div
                    className={`mcp-probe-inline${probeState.result.ok ? ' is-ok' : ' is-error'}`}
                    role="status"
                  >
                    {probeState.result.ok ? (
                      <>
                        <strong>
                          ✓ {probeState.result.tools.length} 个工具 · {probeState.result.latencyMs} ms
                        </strong>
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
              </li>
            );
          })}
        </ul>
      )}

      {dialog !== null ? (
        <McpServerDialog
          {...(dialog.resource === undefined ? {} : { resource: dialog.resource })}
          credentials={credentials}
          roles={roles}
          {...(onRolesChanged === undefined ? {} : { onRolesChanged })}
          onClose={() => setDialog(null)}
          onSaved={(result) => {
            setDialog(null);
            setSyncWarning(result.syncWarning ?? null);
            onReloadResources?.();
            onRolesChanged?.();
          }}
        />
      ) : null}

      {assignResource !== null ? (
        <AssignResourceToAgentsDialog
          resource={assignResource}
          roles={roles}
          onClose={() => setAssignResource(null)}
          onAssigned={() => {
            onRolesChanged?.();
          }}
        />
      ) : null}
    </div>
  );
}
