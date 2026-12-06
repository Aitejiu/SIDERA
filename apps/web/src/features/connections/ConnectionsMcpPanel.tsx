import { useMemo, useState } from 'react';
import { Edit3, Plus, Search, Zap } from 'lucide-react';

import type {
  CredentialSummary,
  McpProbeResult,
  ResourceSummary
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import { isManagedMemoryResource } from '../roles/resources/resourceRefs.js';
import { McpServerDialog } from '../roles/McpServerDialog.js';

interface ConnectionsMcpPanelProps {
  readonly resources: readonly ResourceSummary[];
  readonly resourcesError?: string | null;
  readonly credentials: readonly CredentialSummary[];
  readonly onReloadResources?: () => void;
}

export function ConnectionsMcpPanel({
  resources,
  resourcesError = null,
  credentials,
  onReloadResources
}: ConnectionsMcpPanelProps) {
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<{ readonly resource?: ResourceSummary } | null>(null);
  const [probes, setProbes] = useState<
    ReadonlyMap<string, { readonly busy: boolean; readonly result?: McpProbeResult }>
  >(new Map());

  const mcpResources = useMemo(
    () =>
      resources
        .filter(
          (resource) => resource.kind === 'mcp' && !resource.archived && !isManagedMemoryResource(resource)
        )
        .sort((left, right) => left.name.localeCompare(right.name)),
    [resources]
  );
  const query = search.trim().toLowerCase();
  const visible =
    query === ''
      ? mcpResources
      : mcpResources.filter((resource) =>
          `${resource.name} ${resource.description}`.toLowerCase().includes(query)
        );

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
            transport: 'stdio',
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
        <button type="button" className="primary-button" onClick={() => setDialog({})}>
          <Plus size={14} aria-hidden="true" />
          添加 MCP 服务
        </button>
      </div>

      {resourcesError ? <ErrorNotice message={resourcesError} /> : null}

      {visible.length === 0 ? (
        <div className="role-tab__empty" role="status">
          <Zap size={22} strokeWidth={1.4} aria-hidden="true" />
          <strong>还没有 MCP 服务</strong>
          <p>添加一个 MCP 服务，支持表单或标准 JSON，并可以当场测试连接。</p>
        </div>
      ) : (
        <ul className="mcp-switch-list">
          {visible.map((resource) => {
            const probeState = probes.get(resource.resourceId);
            const transport =
              resource.package !== undefined && 'transport' in resource.package
                ? resource.package.transport
                : 'stdio';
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
                  <span className="mcp-switch-row__summary">
                    {resource.description || '没有说明'}
                  </span>
                  <div className="mcp-switch-row__actions">
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={probeState?.busy === true}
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
                            {probeState.result.latencyMs} ms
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
              </li>
            );
          })}
        </ul>
      )}

      {dialog !== null ? (
        <McpServerDialog
          {...(dialog.resource === undefined ? {} : { resource: dialog.resource })}
          credentials={credentials}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            onReloadResources?.();
          }}
        />
      ) : null}
    </div>
  );
}
