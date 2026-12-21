import * as React from 'react';
import { Cable, KeyRound, Plus, ScanLine } from 'lucide-react';
import type { McpServerRecord } from '../../shared/types';
import { EmptyState, SearchBox, Spinner, Tabs } from '../../shared/ui';

export type ConnectionsTab = 'mcps' | 'secrets' | 'memories';

export interface ConnectionsShelfProps {
  readonly tab: 'mcps' | 'secrets';
  readonly onTabChange: (tab: ConnectionsTab) => void;
  readonly mcps: readonly McpServerRecord[];
  readonly filteredMcps: readonly McpServerRecord[];
  readonly secretKeys: readonly string[];
  readonly loading: boolean;
  readonly mcpQuery: string;
  readonly onMcpQueryChange: (value: string) => void;
  readonly selectedName: string | null;
  readonly isNew: boolean;
  readonly onSelect: (server: McpServerRecord) => void;
  readonly onNew: () => void;
  readonly onOpenDiscovery: () => void;
  readonly onComposeSecret: () => void;
  readonly onSelectSecret: (key: string) => void;
  readonly machineScope?: React.ReactNode;
}

export function ConnectionsShelf(props: ConnectionsShelfProps): React.ReactElement {
  return (
    <aside className="panel-shelf">
      {props.machineScope}
      <div className="shelf-head">
        <div className="shelf-title-row">
          <h1>连接与凭据</h1>
        </div>
        <Tabs
          ariaLabel="连接面板切换"
          active={props.tab}
          onChange={(next) => props.onTabChange(next as ConnectionsTab)}
          tabs={[
            { id: 'mcps', label: 'MCP 服务' },
            { id: 'secrets', label: '凭据保险箱' },
            { id: 'memories', label: '受管记忆' }
          ]}
        />
        {props.tab === 'mcps' ? (
          <>
            <SearchBox
              value={props.mcpQuery}
              onChange={props.onMcpQueryChange}
              placeholder="搜索 MCP 服务"
              ariaLabel="搜索 MCP 服务"
            />
            <div className="shelf-actions">
              <button type="button" className="btn primary sm" onClick={props.onNew}>
                <Plus size={13} aria-hidden="true" />
                新增 MCP
              </button>
              <button
                type="button"
                className="btn subtle sm"
                onClick={props.onOpenDiscovery}
              >
                <ScanLine size={13} aria-hidden="true" />
                扫描本机已有 MCP
              </button>
            </div>
          </>
        ) : (
          <div className="shelf-actions">
            <button
              type="button"
              className="btn primary sm"
              onClick={props.onComposeSecret}
            >
              <KeyRound size={13} aria-hidden="true" />
              存入 / 轮换密钥
            </button>
          </div>
        )}
      </div>
      <div className="shelf-list">
        {props.loading ? (
          <Spinner label="读取连接配置…" />
        ) : props.tab === 'mcps' ? (
          props.filteredMcps.length === 0 ? (
            <EmptyState
              title="暂无 MCP 服务"
              hint="手动新增、套用 4 大快捷模板，或扫描本机已有 MCP 配置。"
            />
          ) : (
            props.filteredMcps.map((server) => (
              <button
                key={server.name}
                type="button"
                className={`shelf-item ${
                  props.selectedName === server.name && !props.isNew ? 'active' : ''
                }`}
                onClick={() => props.onSelect(server)}
              >
                <Cable size={18} aria-hidden="true" style={{ marginTop: 2 }} />
                <span className="shelf-item-main">
                  <span className="shelf-item-title">
                    <span>{server.name}</span>
                    <span className="chip">{server.transport}</span>
                  </span>
                  <span className="small muted truncate">
                    {server.description ||
                      (server.transport === 'stdio' ? server.command : server.url)}
                  </span>
                </span>
              </button>
            ))
          )
        ) : props.secretKeys.length === 0 ? (
          <EmptyState
            title="保险箱为空"
            hint="密钥仅支持只写保存，无明文读取接口。"
          />
        ) : (
          props.secretKeys.map((key) => (
            <button
              key={key}
              type="button"
              className="shelf-item"
              onClick={() => props.onSelectSecret(key)}
            >
              <KeyRound size={17} aria-hidden="true" style={{ marginTop: 2 }} />
              <span className="shelf-item-main">
                <span className="shelf-item-title">{key}</span>
                <span className="small muted">AES-256-GCM 写保护密钥</span>
              </span>
            </button>
          ))
        )}
      </div>
    </aside>
  );
}
