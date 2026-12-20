import * as React from 'react';
import {
  Cable,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  ScanLine,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AuthMode,
  DiscoveredHostMcp,
  McpHostDiscoverResponse,
  McpListResponse,
  McpProbeResult,
  McpServerRecord,
  McpValue,
  SecretKeysResponse
} from '../../shared/types';
import {
  EmptyState,
  Modal,
  Pick,
  SearchBox,
  Spinner,
  Tabs,
  askConfirm,
  notice,
  type PickOption
} from '../../shared/ui';

export interface ConnectionsPanelProps {
  readonly authMode: AuthMode;
}

interface KeyValueRow {
  readonly id: string;
  readonly key: string;
  readonly mode: 'literal' | 'secret';
  readonly value: string;
  readonly secretKey: string;
}

interface McpDraft {
  readonly name: string;
  readonly description: string;
  readonly transport: 'stdio' | 'http';
  readonly command: string;
  readonly argsText: string;
  readonly envRows: readonly KeyValueRow[];
  readonly url: string;
  readonly headerRows: readonly KeyValueRow[];
}

let rowCounter = 0;
function makeRow(
  key = '',
  mode: 'literal' | 'secret' = 'literal',
  value = '',
  secretKey = ''
): KeyValueRow {
  rowCounter += 1;
  return { id: `kv-${rowCounter}`, key, mode, value, secretKey };
}

function draftFromServer(server: McpServerRecord): McpDraft {
  const convertRows = (source: Readonly<Record<string, McpValue>> | undefined): KeyValueRow[] =>
    Object.entries(source ?? {}).map(([key, value]) =>
      value.kind === 'secret'
        ? makeRow(key, 'secret', '', value.secretKey)
        : makeRow(key, 'literal', value.value, '')
    );
  if (server.transport === 'stdio') {
    return {
      name: server.name,
      description: server.description ?? '',
      transport: 'stdio',
      command: server.command,
      argsText: (server.args ?? []).join('\n'),
      envRows: convertRows(server.env),
      url: '',
      headerRows: []
    };
  }
  return {
    name: server.name,
    description: server.description ?? '',
    transport: 'http',
    command: '',
    argsText: '',
    envRows: [],
    url: server.url,
    headerRows: convertRows(server.headers)
  };
}

function emptyDraft(): McpDraft {
  return {
    name: '',
    description: '',
    transport: 'stdio',
    command: '',
    argsText: '',
    envRows: [],
    url: '',
    headerRows: []
  };
}

function rowsToValues(rows: readonly KeyValueRow[]): Record<string, McpValue> | undefined {
  const result: Record<string, McpValue> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key.length === 0) continue;
    result[key] =
      row.mode === 'secret'
        ? { kind: 'secret', secretKey: row.secretKey.trim() }
        : { kind: 'literal', value: row.value };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function draftToRecord(draft: McpDraft): McpServerRecord {
  const name = draft.name.trim();
  const description = draft.description.trim();
  if (draft.transport === 'stdio') {
    const args = draft.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const env = rowsToValues(draft.envRows);
    return {
      name,
      ...(description.length > 0 ? { description } : {}),
      transport: 'stdio',
      command: draft.command.trim(),
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { env } : {})
    };
  }
  const headers = rowsToValues(draft.headerRows);
  return {
    name,
    ...(description.length > 0 ? { description } : {}),
    transport: 'http',
    url: draft.url.trim(),
    ...(headers ? { headers } : {})
  };
}

function draftFromDiscovered(entry: DiscoveredHostMcp): McpDraft {
  if (entry.transport === 'stdio') {
    return {
      name: entry.name,
      description: `从 ${entry.sourcePath} 发现`,
      transport: 'stdio',
      command: entry.command ?? '',
      argsText: (entry.args ?? []).join('\n'),
      envRows: (entry.envKeys ?? []).map((key) => makeRow(key, 'literal', '', '')),
      url: '',
      headerRows: []
    };
  }
  return {
    name: entry.name,
    description: `从 ${entry.sourcePath} 发现`,
    transport: 'http',
    command: '',
    argsText: '',
    envRows: [],
    url: entry.url ?? '',
    headerRows: (entry.headerNames ?? []).map((name) => makeRow(name, 'literal', '', ''))
  };
}

function KeyValueEditor(props: {
  readonly title: string;
  readonly keyLabel: string;
  readonly rows: readonly KeyValueRow[];
  readonly secretKeys: readonly string[];
  readonly onChange: (rows: KeyValueRow[]) => void;
}): React.ReactElement {
  const updateRow = (id: string, patch: Partial<KeyValueRow>): void => {
    props.onChange(
      props.rows.map((row) => (row.id === id ? { ...row, ...patch } : row))
    );
  };
  const removeRow = (id: string): void => {
    props.onChange(props.rows.filter((row) => row.id !== id));
  };
  const modeOptions: readonly PickOption<'literal' | 'secret'>[] = [
    { value: 'literal', label: '明文 literal' },
    { value: 'secret', label: '密钥引用 secret' }
  ];
  return (
    <div className="kv-editor">
      <div className="row between wrap">
        <span className="section-title">{props.title}</span>
        <button
          type="button"
          className="btn subtle sm"
          onClick={() => props.onChange([...props.rows, makeRow()])}
        >
          <Plus size={13} aria-hidden="true" />
          添加一行
        </button>
      </div>
      {props.rows.length === 0 ? (
        <span className="field-hint">暂无条目，可添加 {props.keyLabel} 与字面值或保险箱密钥引用。</span>
      ) : (
        <div className="kv-list">
          <div className="kv-row header">
            <span>{props.keyLabel}</span>
            <span>绑定方式 / 值</span>
            <span />
          </div>
          {props.rows.map((row) => (
            <div className="kv-row" key={row.id}>
              <input
                className="input mono"
                aria-label={`${props.keyLabel}名称`}
                placeholder={props.keyLabel}
                value={row.key}
                onChange={(event) => updateRow(row.id, { key: event.target.value })}
              />
              <div className="row">
                <div style={{ width: 150, flex: '0 0 auto', maxWidth: '48%' }}>
                  <Pick
                    ariaLabel={`${props.keyLabel} 绑定类型`}
                    value={row.mode}
                    options={modeOptions}
                    onChange={(value) => updateRow(row.id, { mode: value })}
                  />
                </div>
                {row.mode === 'secret' ? (
                  <input
                    className="input mono grow"
                    aria-label={`${props.keyLabel} 密钥引用`}
                    placeholder="secretKey（来自凭据保险箱）"
                    list="secret-key-suggestions"
                    value={row.secretKey}
                    onChange={(event) => updateRow(row.id, { secretKey: event.target.value })}
                  />
                ) : (
                  <input
                    className="input mono grow"
                    aria-label={`${props.keyLabel} 字面值`}
                    placeholder="literal value"
                    value={row.value}
                    onChange={(event) => updateRow(row.id, { value: event.target.value })}
                  />
                )}
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="删除条目"
                onClick={() => removeRow(row.id)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
      <datalist id="secret-key-suggestions">
        {props.secretKeys.map((key) => (
          <option key={key} value={key} />
        ))}
      </datalist>
    </div>
  );
}

export function ConnectionsPanel(props: ConnectionsPanelProps): React.ReactElement {
  const [tab, setTab] = React.useState<'mcps' | 'secrets'>('mcps');
  const [mcps, setMcps] = React.useState<McpServerRecord[]>([]);
  const [secretKeys, setSecretKeys] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [selectedName, setSelectedName] = React.useState<string | null>(null);
  const [isNew, setIsNew] = React.useState(false);
  const [draft, setDraft] = React.useState<McpDraft>(() => emptyDraft());
  const [saving, setSaving] = React.useState(false);
  const [probe, setProbe] = React.useState<McpProbeResult | null>(null);
  const [probeBusy, setProbeBusy] = React.useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [discoverOpen, setDiscoverOpen] = React.useState(false);
  const [discovering, setDiscovering] = React.useState(false);
  const [discoverError, setDiscoverError] = React.useState<string | null>(null);
  const [discovered, setDiscovered] = React.useState<DiscoveredHostMcp[]>([]);
  const [discoverQuery, setDiscoverQuery] = React.useState('');
  const [newSecretKey, setNewSecretKey] = React.useState('');
  const [newSecretValue, setNewSecretValue] = React.useState('');
  const [secretBusy, setSecretBusy] = React.useState(false);
  const [mcpQuery, setMcpQuery] = React.useState('');

  const loadAll = React.useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [mcpsRes, keysRes] = await Promise.all([
        apiFetch<McpListResponse>('/api/connections/mcps'),
        apiFetch<SecretKeysResponse>('/api/connections/secrets')
      ]);
      setMcps(mcpsRes.mcps);
      setSecretKeys(keysRes.keys);
      if (selectedName && mcpsRes.mcps.some((server) => server.name === selectedName)) {
        // Keep current selection.
      }
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selectServer = (server: McpServerRecord): void => {
    setSelectedName(server.name);
    setIsNew(false);
    setDraft(draftFromServer(server));
    setProbe(null);
    setMobileDetailOpen(true);
  };

  const startNew = (): void => {
    setSelectedName(null);
    setIsNew(true);
    setDraft(emptyDraft());
    setProbe(null);
    setMobileDetailOpen(true);
  };

  const refreshSecrets = async (): Promise<void> => {
    const keysRes = await apiFetch<SecretKeysResponse>('/api/connections/secrets');
    setSecretKeys(keysRes.keys);
  };

  const saveMcp = async (): Promise<void> => {
    if (draft.name.trim().length === 0) {
      notice('请填写 MCP 名称', 'warn');
      return;
    }
    for (const row of [...draft.envRows, ...draft.headerRows]) {
      if (row.key.trim().length > 0 && row.mode === 'secret' && row.secretKey.trim().length === 0) {
        notice('密钥引用行必须填写 secretKey', 'warn');
        return;
      }
    }
    if (draft.transport === 'stdio' && draft.command.trim().length === 0) {
      notice('stdio MCP 必须填写 command', 'warn');
      return;
    }
    if (draft.transport === 'http' && draft.url.trim().length === 0) {
      notice('http MCP 必须填写 url', 'warn');
      return;
    }
    setSaving(true);
    try {
      const record = draftToRecord(draft);
      const response = isNew
        ? await apiRequest<{ readonly server: McpServerRecord }>(
            'POST',
            '/api/connections/mcps',
            record
          )
        : await apiRequest<{ readonly server: McpServerRecord }>(
            'PUT',
            `/api/connections/mcps/${encodeURIComponent(selectedName ?? record.name)}`,
            record
          );
      setMcps((previous) => {
        const exists = previous.some((server) => server.name === response.server.name);
        return exists
          ? previous.map((server) =>
              server.name === response.server.name ? response.server : server
            )
          : [...previous, response.server].sort((a, b) => a.name.localeCompare(b.name));
      });
      setSelectedName(response.server.name);
      setIsNew(false);
      setDraft(draftFromServer(response.server));
      notice('MCP 服务定义已保存', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const deleteMcp = async (): Promise<void> => {
    if (isNew || !selectedName) return;
    const confirmed = await askConfirm({
      title: '删除 MCP 服务',
      message: `确定删除 MCP 服务「${selectedName}」吗？`,
      confirmLabel: '删除',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/connections/mcps/${encodeURIComponent(selectedName)}`);
      const remaining = mcps.filter((server) => server.name !== selectedName);
      setMcps(remaining);
      setSelectedName(null);
      setIsNew(false);
      setDraft(emptyDraft());
      setProbe(null);
      notice('MCP 服务已删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const runProbe = async (): Promise<void> => {
    setProbeBusy(true);
    try {
      const targetPayload = isNew || !selectedName
        ? { server: draftToRecord(draft), timeoutMs: 8000 }
        : { name: selectedName, timeoutMs: 8000 };
      const result = await apiRequest<McpProbeResult>(
        'POST',
        '/api/connections/mcps/probe',
        targetPayload
      );
      setProbe(result);
      notice(result.ok ? 'MCP 握手成功' : `MCP 探针失败：${result.error ?? '未知错误'}`, result.ok ? 'ok' : 'warn');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setProbeBusy(false);
    }
  };

  const openDiscovery = async (): Promise<void> => {
    setDiscoverOpen(true);
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const response = await apiFetch<McpHostDiscoverResponse>(
        '/api/connections/mcps-host/discover'
      );
      setDiscovered([...response.mcps]);
    } catch (error) {
      setDiscoverError(errorMessage(error));
    } finally {
      setDiscovering(false);
    }
  };

  const applyDiscovered = (entry: DiscoveredHostMcp): void => {
    setDraft(draftFromDiscovered(entry));
    setIsNew(true);
    setSelectedName(null);
    setProbe(null);
    setDiscoverOpen(false);
    setMobileDetailOpen(true);
    notice(`已填入发现配置「${entry.name}」，可继续编辑后保存`, 'info');
  };

  const saveSecret = async (): Promise<void> => {
    const key = newSecretKey.trim();
    if (key.length === 0) {
      notice('请填写密钥名称', 'warn');
      return;
    }
    if (newSecretValue.length === 0) {
      notice('请填写要写入的密钥值', 'warn');
      return;
    }
    setSecretBusy(true);
    try {
      await apiRequest('PUT', `/api/connections/secrets/${encodeURIComponent(key)}`, {
        value: newSecretValue
      });
      setNewSecretValue('');
      await refreshSecrets();
      notice(`密钥「${key}」已写入 AES-256-GCM 保险箱`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSecretBusy(false);
    }
  };

  const deleteSecret = async (key: string): Promise<void> => {
    const confirmed = await askConfirm({
      title: '删除密钥',
      message: `确定从凭据保险箱删除「${key}」吗？引用它的 MCP 服务将无法再解析该密钥。`,
      confirmLabel: '删除密钥',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/connections/secrets/${encodeURIComponent(key)}`);
      await refreshSecrets();
      notice(`密钥「${key}」已删除`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const filteredMcps = React.useMemo(() => {
    const keyword = mcpQuery.trim().toLowerCase();
    if (!keyword) return mcps;
    return mcps.filter(
      (server) =>
        server.name.toLowerCase().includes(keyword) ||
        (server.description ?? '').toLowerCase().includes(keyword)
    );
  }, [mcps, mcpQuery]);

  const filteredDiscovered = React.useMemo(() => {
    const keyword = discoverQuery.trim().toLowerCase();
    if (!keyword) return discovered;
    return discovered.filter(
      (entry) =>
        entry.name.toLowerCase().includes(keyword) ||
        entry.sourcePath.toLowerCase().includes(keyword)
    );
  }, [discovered, discoverQuery]);

  const transportOptions: readonly PickOption<'stdio' | 'http'>[] = [
    { value: 'stdio', label: 'stdio（本机子进程）' },
    { value: 'http', label: 'http（Streamable HTTP）' }
  ];

  const canInlineProbe = props.authMode === 'local_loopback';
  const inlineProbeBlocked = (isNew || !selectedName) && !canInlineProbe;

  return (
    <>
      <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        <aside className="panel-shelf">
          <div className="shelf-head">
            <div className="shelf-title-row">
              <h1>连接与凭据</h1>
            </div>
            <Tabs
              ariaLabel="连接面板切换"
              active={tab}
              onChange={(next) => {
                setTab(next as 'mcps' | 'secrets');
                setMobileDetailOpen(false);
              }}
              tabs={[
                { id: 'mcps', label: 'MCP 服务' },
                { id: 'secrets', label: '凭据保险箱' }
              ]}
            />
            {tab === 'mcps' ? (
              <>
                <SearchBox
                  value={mcpQuery}
                  onChange={setMcpQuery}
                  placeholder="搜索 MCP 服务"
                  ariaLabel="搜索 MCP 服务"
                />
                <div className="shelf-actions">
                  <button type="button" className="btn primary sm" onClick={startNew}>
                    <Plus size={13} aria-hidden="true" />
                    新增 MCP
                  </button>
                  <button type="button" className="btn subtle sm" onClick={() => void openDiscovery()}>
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
                  onClick={() => setMobileDetailOpen(true)}
                >
                  <KeyRound size={13} aria-hidden="true" />
                  存入 / 轮换密钥
                </button>
              </div>
            )}
          </div>
          <div className="shelf-list">
            {loading ? (
              <Spinner label="读取连接配置…" />
            ) : tab === 'mcps' ? (
              filteredMcps.length === 0 ? (
                <EmptyState title="暂无 MCP 服务" hint="手动新增，或扫描本机已有 MCP 配置。" />
              ) : (
                filteredMcps.map((server) => (
                  <button
                    key={server.name}
                    type="button"
                    className={`shelf-item ${selectedName === server.name && !isNew ? 'active' : ''}`}
                    onClick={() => selectServer(server)}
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
            ) : secretKeys.length === 0 ? (
              <EmptyState title="保险箱为空" hint="密钥仅支持只写保存，无明文读取接口。" />
            ) : (
              secretKeys.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="shelf-item"
                  onClick={() => {
                    setNewSecretKey(key);
                    setMobileDetailOpen(true);
                  }}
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

        <section className="panel-detail">
          {tab === 'mcps' ? (
            <>
              <div className="detail-head">
                <div className="detail-title-row">
                  <div className="detail-title-block">
                    <div className="row wrap">
                      <button
                        type="button"
                        className="btn ghost sm mobile-back"
                        onClick={() => setMobileDetailOpen(false)}
                      >
                        ‹ 返回
                      </button>
                      <h2>{isNew || !selectedName ? (isNew ? '新增 MCP 服务' : '选择或新增 MCP 服务') : draft.name}</h2>
                      {!isNew && selectedName ? <span className="chip">{draft.transport}</span> : null}
                    </div>
                    <div className="detail-subtitle">
                      <ShieldCheck size={14} aria-hidden="true" />
                      <span>敏感字段只保存 secretKey 引用，服务端绝不回传密钥明文</span>
                    </div>
                  </div>
                  <div className="detail-actions">
                    {isNew || !selectedName ? null : (
                      <button type="button" className="btn danger" onClick={() => void deleteMcp()}>
                        <Trash2 size={14} aria-hidden="true" />
                        删除
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => void runProbe()}
                      disabled={probeBusy || inlineProbeBlocked}
                      title={
                        inlineProbeBlocked
                          ? '远端设备仅可探测已登记的 MCP 服务名称'
                          : undefined
                      }
                    >
                      <PlugIcon />
                      {probeBusy ? '测试中…' : '测试连通性与工具列表'}
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => void saveMcp()}
                      disabled={saving}
                    >
                      <Save size={14} aria-hidden="true" />
                      {saving ? '保存中…' : '保存 MCP'}
                    </button>
                  </div>
                </div>
              </div>
              <div className="detail-body">
                {!isNew && !selectedName ? (
                  <EmptyState
                    title="未选择 MCP 服务"
                    hint="从左侧选择已登记服务，或点击「新增 MCP」/「扫描本机已有 MCP」。"
                  />
                ) : (
                  <>
                    <div className="card">
                      <div className="form-grid">
                        <div className="field">
                          <label htmlFor="mcp-name">名称</label>
                          <input
                            id="mcp-name"
                            className="input mono"
                            value={draft.name}
                            disabled={!isNew}
                            placeholder="例如 local-http-mcp"
                            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label>传输方式 transport</label>
                          <Pick
                            ariaLabel="MCP 传输方式"
                            value={draft.transport}
                            options={transportOptions}
                            disabled={!isNew}
                            onChange={(value) => setDraft({ ...draft, transport: value })}
                          />
                        </div>
                        <div className="field span-2">
                          <label htmlFor="mcp-description">描述</label>
                          <input
                            id="mcp-description"
                            className="input"
                            value={draft.description}
                            placeholder="可选说明"
                            onChange={(event) =>
                              setDraft({ ...draft, description: event.target.value })
                            }
                          />
                        </div>
                        {draft.transport === 'stdio' ? (
                          <>
                            <div className="field">
                              <label htmlFor="mcp-command">可执行命令 command</label>
                              <input
                                id="mcp-command"
                                className="input mono"
                                value={draft.command}
                                placeholder="/usr/local/bin/my-mcp"
                                onChange={(event) =>
                                  setDraft({ ...draft, command: event.target.value })
                                }
                              />
                            </div>
                            <div className="field">
                              <label htmlFor="mcp-args">参数 args（每行一个）</label>
                              <textarea
                                id="mcp-args"
                                className="textarea mono"
                                value={draft.argsText}
                                placeholder="--stdio&#10;--verbose"
                                onChange={(event) =>
                                  setDraft({ ...draft, argsText: event.target.value })
                                }
                              />
                            </div>
                          </>
                        ) : (
                          <div className="field span-2">
                            <label htmlFor="mcp-url">服务 URL</label>
                            <input
                              id="mcp-url"
                              className="input mono"
                              value={draft.url}
                              placeholder="http://127.0.0.1:8080/mcp"
                              onChange={(event) => setDraft({ ...draft, url: event.target.value })}
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="card">
                      {draft.transport === 'stdio' ? (
                        <KeyValueEditor
                          title="环境变量 env"
                          keyLabel="环境变量"
                          rows={draft.envRows}
                          secretKeys={secretKeys}
                          onChange={(rows) => setDraft({ ...draft, envRows: rows })}
                        />
                      ) : (
                        <KeyValueEditor
                          title="HTTP Headers"
                          keyLabel="Header"
                          rows={draft.headerRows}
                          secretKeys={secretKeys}
                          onChange={(rows) => setDraft({ ...draft, headerRows: rows })}
                        />
                      )}
                    </div>

                    {probe ? (
                      <div className="card" data-testid="mcp-probe-result">
                        <div className="row between wrap">
                          <div className="card-title">
                            <Cable size={15} aria-hidden="true" />
                            探针结果
                          </div>
                          <div className="row wrap">
                            <span className={`chip ${probe.ok ? 'ok' : 'bad'}`}>
                              {probe.ok ? '握手成功' : '握手失败'}
                            </span>
                            <span className="chip">{probe.transport}</span>
                            <span className="chip">{probe.durationMs} ms</span>
                          </div>
                        </div>
                        {probe.serverInfo ? (
                          <div className="small muted">
                            服务：{probe.serverInfo.name ?? '未知'} {probe.serverInfo.version ? `v${probe.serverInfo.version}` : ''}
                            {probe.protocolVersion ? ` · 协议 ${probe.protocolVersion}` : ''}
                          </div>
                        ) : null}
                        {probe.error ? <div className="error-text">{probe.error}</div> : null}
                        {probe.tools.length > 0 ? (
                          <div className="tool-list">
                            {probe.tools.map((tool) => (
                              <div className="tool-item" key={tool.name}>
                                <strong className="mono">{tool.name}</strong>
                                {tool.description ? (
                                  <div className="small muted">{tool.description}</div>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="small muted">未返回工具列表。</div>
                        )}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="detail-head">
                <div className="detail-title-row">
                  <div className="detail-title-block">
                    <div className="row wrap">
                      <button
                        type="button"
                        className="btn ghost sm mobile-back"
                        onClick={() => setMobileDetailOpen(false)}
                      >
                        ‹ 返回
                      </button>
                      <h2>凭据保险箱 (AES-256-GCM)</h2>
                      <span className="chip">{secretKeys.length} 个密钥</span>
                    </div>
                    <div className="detail-subtitle">
                      <ShieldCheck size={14} aria-hidden="true" />
                      <span>只写管理：可存入、轮换、删除；服务端无任何明文读取接口</span>
                    </div>
                  </div>
                </div>
              </div>
              <div className="detail-body">
                <div className="card">
                  <div className="card-title">
                    <KeyRound size={15} aria-hidden="true" />
                    存入 / 轮换密钥
                  </div>
                  <div className="form-grid">
                    <div className="field">
                      <label htmlFor="secret-key-input">密钥名称 key</label>
                      <input
                        id="secret-key-input"
                        className="input mono"
                        value={newSecretKey}
                        placeholder="例如 OPENAI_API_KEY"
                        onChange={(event) => setNewSecretKey(event.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="secret-value-input">密钥值（仅提交，不回显）</label>
                      <input
                        id="secret-value-input"
                        className="input mono"
                        type="password"
                        autoComplete="off"
                        value={newSecretValue}
                        placeholder="写入后立即清空"
                        onChange={(event) => setNewSecretValue(event.target.value)}
                      />
                    </div>
                  </div>
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => void saveSecret()}
                      disabled={secretBusy}
                    >
                      <Save size={14} aria-hidden="true" />
                      {secretBusy ? '写入中…' : '保存到保险箱'}
                    </button>
                    <span className="small muted">
                      文件以 0600 权限落盘，主密钥本机生成；MCP 服务通过 secretKey 引用。
                    </span>
                  </div>
                </div>

                <div className="col">
                  <div className="section-title">已保存密钥索引</div>
                  {secretKeys.length === 0 ? (
                    <EmptyState title="保险箱为空" hint="保存第一个密钥后即可在 MCP env / headers 中以 secret 引用。" />
                  ) : (
                    secretKeys.map((key) => (
                      <div className="secret-row" key={key}>
                        <div className="row">
                          <KeyRound size={15} aria-hidden="true" />
                          <span className="mono">{key}</span>
                        </div>
                        <button
                          type="button"
                          className="btn danger sm"
                          onClick={() => void deleteSecret(key)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          删除密钥
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      <Modal
        open={discoverOpen}
        title="扫描本机已有 MCP 配置"
        onClose={() => setDiscoverOpen(false)}
        width={640}
        footer={
          <button type="button" className="btn ghost" onClick={() => setDiscoverOpen(false)}>
            关闭
          </button>
        }
      >
        <SearchBox
          value={discoverQuery}
          onChange={setDiscoverQuery}
          placeholder="搜索发现的 MCP 名称 / 来源路径"
          ariaLabel="搜索本机发现 MCP"
        />
        {discovering ? <Spinner label="扫描宿主机 MCP 配置…" /> : null}
        {discoverError ? <div className="compat-banner bad">{discoverError}</div> : null}
        {!discovering && !discoverError && filteredDiscovered.length === 0 ? (
          <EmptyState title="未发现本机 MCP 配置" hint="已扫描常见宿主机工具的 MCP 配置路径。" />
        ) : (
          <div className="discovery-list">
            {filteredDiscovered.map((entry) => (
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
                    onClick={() => applyDiscovered(entry)}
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
    </>
  );
}

function PlugIcon(): React.ReactElement {
  return <Cable size={14} aria-hidden="true" />;
}

export default ConnectionsPanel;
