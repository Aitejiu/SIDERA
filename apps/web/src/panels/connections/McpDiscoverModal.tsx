import * as React from 'react';
import { apiFetch, errorMessage } from '../../shared/api';
import type { DiscoveredHostMcp, McpHostDiscoverResponse } from '../../shared/types';
import { EmptyState, Modal, SearchBox, Spinner } from '../../shared/ui';

export interface McpDiscoverModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onApply: (entry: DiscoveredHostMcp) => void;
}

export function McpDiscoverModal(props: McpDiscoverModalProps): React.ReactElement {
  const [discovering, setDiscovering] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [discovered, setDiscovered] = React.useState<readonly DiscoveredHostMcp[]>([]);
  const [query, setQuery] = React.useState('');

  React.useEffect(() => {
    if (!props.open) return;
    let cancelled = false;
    setDiscovering(true);
    setError(null);
    setDiscovered([]);
    setQuery('');
    void (async () => {
      try {
        const response = await apiFetch<McpHostDiscoverResponse>(
          '/api/connections/mcps-host/discover'
        );
        if (!cancelled) setDiscovered(Array.isArray(response?.mcps) ? response.mcps : []);
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      } finally {
        if (!cancelled) setDiscovering(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.open]);

  const filtered = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return discovered;
    return discovered.filter(
      (entry) =>
        entry.name.toLowerCase().includes(keyword) ||
        entry.sourcePath.toLowerCase().includes(keyword)
    );
  }, [discovered, query]);

  return (
    <Modal
      open={props.open}
      title="扫描本机已有 MCP 配置"
      onClose={props.onClose}
      width={640}
      footer={
        <button type="button" className="btn ghost" onClick={props.onClose}>
          关闭
        </button>
      }
    >
      <SearchBox
        value={query}
        onChange={setQuery}
        placeholder="搜索发现的 MCP 名称 / 来源路径"
        ariaLabel="搜索本机发现 MCP"
      />
      {discovering ? <Spinner label="扫描宿主机 MCP 配置…" /> : null}
      {error ? <div className="compat-banner bad">{error}</div> : null}
      {!discovering && !error && filtered.length === 0 ? (
        <EmptyState
          title="未发现本机 MCP 配置"
          hint="已只读扫描常见宿主机工具的 MCP 配置路径。"
        />
      ) : (
        <div className="discovery-list">
          {filtered.map((entry) => (
            <div className="card" key={`${entry.sourcePath}:${entry.name}`}>
              <div className="row between wrap">
                <div className="row wrap">
                  <strong>{entry.name}</strong>
                  <span className="chip">{entry.transport}</span>
                  {entry.sensitiveKeys.length > 0 ? (
                    <span className="chip warn">敏感键：{entry.sensitiveKeys.join(', ')}</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => props.onApply(entry)}
                >
                  填入表单
                </button>
              </div>
              <div className="small muted mono truncate">{entry.sourcePath}</div>
              <div className="small muted mono truncate">
                {entry.transport === 'stdio'
                  ? [entry.command, ...(entry.args ?? [])].filter(Boolean).join(' ')
                  : (entry.url ?? '')}
              </div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
