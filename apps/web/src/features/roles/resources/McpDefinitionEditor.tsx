import { useEffect, useRef, useState } from 'react';
import { Plus, Save, Trash2 } from 'lucide-react';

import type {
  CredentialSummary,
  McpDefinition,
  McpTransport,
  McpValue,
  ResourceOwnership,
  ResourceSummary,
  RoleSummary
} from '../../chat/types.js';
import { ApiError, chatApi } from '../../../shared/api/client.js';
import { Dialog } from '../../../shared/ui/Dialog.js';
import { StudioSelect } from '../../../shared/ui/StudioSelect.js';
import { expandHomeInput } from '../../chat/recentWorkspaces.js';

export interface McpValueRow {
  readonly key: string;
  readonly kind: 'literal' | 'secret';
  readonly value: string;
  readonly credentialId: string;
}

interface EditorState {
  readonly transport: McpTransport;
  readonly enabled: boolean;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly url: string;
  readonly environment: readonly McpValueRow[];
  readonly headers: readonly McpValueRow[];
}

const blank: EditorState = {
  transport: 'stdio',
  enabled: true,
  command: [''],
  cwd: '',
  url: '',
  environment: [],
  headers: []
};

function rowsFromValues(values: Readonly<Record<string, McpValue>> | undefined): McpValueRow[] {
  return Object.entries(values ?? {}).map(([key, value]) =>
    value.kind === 'secret'
      ? { key, kind: 'secret', value: '', credentialId: value.credentialId }
      : { key, kind: 'literal', value: value.value, credentialId: '' }
  );
}

function stateFromDefinition(definition: McpDefinition): EditorState {
  if (definition.transport === 'stdio') {
    return {
      transport: 'stdio',
      enabled: definition.enabled,
      command: [...definition.command],
      cwd: definition.cwd ?? '',
      url: '',
      environment: rowsFromValues(definition.environment),
      headers: []
    };
  }
  return {
    transport: 'http',
    enabled: definition.enabled,
    command: [''],
    cwd: '',
    url: definition.url,
    environment: [],
    headers: rowsFromValues(definition.headers)
  };
}

function valueMap(
  rows: readonly McpValueRow[]
): { readonly values?: Readonly<Record<string, McpValue>>; readonly error?: string } {
  const values: Record<string, McpValue> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key === '') {
      if (row.value !== '' || row.credentialId !== '') {
        return { error: '环境变量/Header 名称不能为空。' };
      }
      continue;
    }
    if (values[key] !== undefined) return { error: `重复的名称：${key}` };
    if (row.kind === 'secret') {
      if (row.credentialId === '') return { error: `${key} 需要选择一个 MCP 凭据。` };
      values[key] = { kind: 'secret', credentialId: row.credentialId };
    } else {
      values[key] = { kind: 'literal', value: row.value };
    }
  }
  return Object.keys(values).length === 0 ? {} : { values };
}

export function definitionFromEditor(state: EditorState): { definition?: McpDefinition; error?: string } {
  if (state.transport === 'stdio') {
    if (state.command.length === 0 || state.command.some((arg) => arg === '')) {
      return { error: '命令参数不能为空；每个参数单独一行，不拼接 shell。' };
    }
    const environment = valueMap(state.environment);
    if (environment.error !== undefined) return { error: environment.error };
    return {
      definition: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: state.enabled,
        command: [...state.command],
        ...(state.cwd.trim() === '' ? {} : { cwd: state.cwd }),
        ...(environment.values === undefined || Object.keys(environment.values).length === 0
          ? {}
          : { environment: environment.values })
      }
    };
  }
  if (state.url.trim() === '') return { error: 'HTTP URL 不能为空。' };
  const headers = valueMap(state.headers);
  if (headers.error !== undefined) return { error: headers.error };
  return {
    definition: {
      format: 'sidera-mcp-v1',
      transport: 'http',
      enabled: state.enabled,
      url: state.url,
      ...(headers.values === undefined || Object.keys(headers.values).length === 0
        ? {}
        : { headers: headers.values })
    }
  };
}

function credentialLabel(credential: CredentialSummary): string {
  return `${credential.alias} · V${credential.version}`;
}

function ValueRows({
  label,
  rows,
  credentials,
  onChange
}: {
  readonly label: string;
  readonly rows: readonly McpValueRow[];
  readonly credentials: readonly CredentialSummary[];
  readonly onChange: (rows: readonly McpValueRow[]) => void;
}) {
  const usable = credentials.filter(
    (credential) => credential.usage === 'mcp' && credential.status === 'active'
  );
  const update = (index: number, patch: Partial<McpValueRow>) => {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  };
  return (
    <div className="mcp-value-rows">
      <div className="mcp-value-rows__header">
        <span>{label}</span>
        <button
          type="button"
          className="quiet-button"
          onClick={() =>
            onChange([...rows, { key: '', kind: 'literal', value: '', credentialId: '' }])
          }
        >
          <Plus size={13} aria-hidden="true" />
          添加
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="config-muted-block">没有 {label}。</p>
      ) : (
        rows.map((row, index) => {
          const invalidCredential =
            row.kind === 'secret' &&
            row.credentialId !== '' &&
            !usable.some((credential) => credential.credentialId === row.credentialId);
          return (
            <div className="mcp-value-row" key={`${label}:${index}`}>
              <input
                aria-label={`${label}名称 ${index + 1}`}
                placeholder="名称"
                value={row.key}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => update(index, { key: event.target.value })}
              />
              <StudioSelect<'literal' | 'secret'>
                ariaLabel={`${label}类型 ${index + 1}`}
                size="sm"
                value={row.kind}
                options={[
                  { value: 'literal', label: 'Literal' },
                  { value: 'secret', label: 'MCP 凭据' }
                ]}
                onChange={(kind) => update(index, { kind })}
              />
              {row.kind === 'literal' ? (
                <input
                  aria-label={`${label}值 ${index + 1}`}
                  placeholder="值"
                  value={row.value}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => update(index, { value: event.target.value })}
                />
              ) : (
                <StudioSelect
                  ariaLabel={`${label}凭据 ${index + 1}`}
                  size="sm"
                  placeholder="选择 MCP 凭据"
                  value={row.credentialId}
                  searchable
                  options={[
                    ...usable.map((credential) => ({
                      value: credential.credentialId,
                      label: credentialLabel(credential)
                    })),
                    ...(invalidCredential
                      ? [
                          {
                            value: row.credentialId,
                            label: `原引用不可用 · ${row.credentialId}`,
                            disabled: true
                          }
                        ]
                      : [])
                  ]}
                  onChange={(credentialId) => update(index, { credentialId })}
                />
              )}
              <button
                type="button"
                className="icon-button"
                aria-label={`移除 ${label} ${index + 1}`}
                onClick={() => onChange(rows.filter((_, rowIndex) => rowIndex !== index))}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
          );
        })
      )}
      <p className="config-footnote">
        只有明确 <code>usage=mcp</code> 且 active 的现有凭据可选；失效原引用保留显示，不猜替代。
      </p>
    </div>
  );
}

export function McpDefinitionEditor({
  role,
  resource,
  credentials,
  onClose,
  onSaved,
  onSaveAndBind,
  onDefinitionSaved
}: {
  readonly role: RoleSummary;
  readonly resource?: ResourceSummary;
  readonly credentials: readonly CredentialSummary[];
  readonly onClose: () => void;
  readonly onSaved: (resource: ResourceSummary, bound?: boolean) => void;
  readonly onSaveAndBind?: (resource: ResourceSummary) => void | Promise<void>;
  readonly onDefinitionSaved?: (resource: ResourceSummary) => void;
}) {
  const [base, setBase] = useState<ResourceSummary | undefined>(resource);
  const [name, setName] = useState(resource?.name ?? '');
  const [description, setDescription] = useState(resource?.description ?? '');
  const [ownership, setOwnership] = useState<'shared' | 'role'>(
    resource?.ownership?.kind === 'role' ? 'role' : 'shared'
  );
  const [state, setState] = useState<EditorState>(blank);
  const [loading, setLoading] = useState(resource !== undefined && !resource.missing.includes('body'));
  const [busy, setBusy] = useState(false);
  const [cwdBrowsing, setCwdBrowsing] = useState(false);
  const [dirty, setDirty] = useState(resource === undefined || resource.missing.includes('body'));
  const [error, setError] = useState<string | null>(null);
  const [bindingError, setBindingError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const request = useRef(0);

  useEffect(() => {
    if (resource === undefined) return;
    const roleId = resource.ownership?.kind === 'role' ? resource.ownership.roleId : undefined;
    if (resource.missing.includes('body') || resource.package === undefined) {
      setBase(resource);
      setLoading(false);
      return;
    }
    const requestId = ++request.current;
    setLoading(true);
    setError(null);
    void chatApi
      .getMcpDefinition(resource.resourceId, resource.revision, roleId)
      .then((read) => {
        if (requestId !== request.current) return;
        setBase(resource);
        setState(stateFromDefinition(read.definition));
        setDirty(false);
      })
      .catch((readError: unknown) => {
        if (requestId !== request.current) return;
        if (readError instanceof ApiError && readError.reasonCode === 'resource_package_missing') {
          setBase(resource);
          return;
        }
        setError(readError instanceof Error ? readError.message : String(readError));
      })
      .finally(() => {
        if (requestId === request.current) setLoading(false);
      });
    return () => {
      request.current += 1;
    };
  }, [resource]);

  const update = (patch: Partial<EditorState>) => {
    setState((current) => ({ ...current, ...patch }));
    setDirty(true);
    setError(null);
    setNotice(null);
  };

  const refreshBase = async () => {
    if (base === undefined || busy) return;
    setBusy(true);
    setError(null);
    try {
      const latest = await chatApi.getResource(base.resourceId);
      setBase(latest);
      setConflict(false);
      setNotice(`已核对最新修订 ${latest.revision}；当前定义草稿保留。`);
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
    } finally {
      setBusy(false);
    }
  };

  const expandCwd = async (rawPath: string): Promise<string> => {
    const trimmed = rawPath.trim();
    if (!trimmed.startsWith('~')) return trimmed;
    const browse = await chatApi.browseWorkspaceDirectories();
    const homeDirectory = browse.homeDirectory ?? null;
    if (homeDirectory === null) {
      throw new Error(
        '当前未开放主目录快捷展开，请点击「选择目录…」或输入以 / 开头的绝对路径。'
      );
    }
    return expandHomeInput(trimmed, homeDirectory);
  };

  const browseCwd = async () => {
    if (cwdBrowsing || busy) return;
    setCwdBrowsing(true);
    setError(null);
    try {
      const candidate = state.cwd.trim();
      const result = await chatApi.pickSystemPath({
        mode: 'directory',
        prompt: '选择 MCP 服务工作目录',
        ...(candidate.startsWith('/') ? { defaultPath: candidate } : {}),
        authorizeWorkspace: false
      });
      if (!result.cancelled && result.path !== null) {
        update({ cwd: result.path });
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : String(pickError));
    } finally {
      setCwdBrowsing(false);
    }
  };

  const save = async (mode: 'save' | 'bind' = 'save') => {
    if (busy) return;
    let built: { definition?: McpDefinition; error?: string };
    try {
      const cwd = await expandCwd(state.cwd);
      built = definitionFromEditor(cwd === state.cwd ? state : { ...state, cwd });
    } catch (cwdError) {
      setError(cwdError instanceof Error ? cwdError.message : String(cwdError));
      return;
    }
    if (built.definition === undefined) {
      setError(built.error ?? 'MCP 定义不完整。');
      return;
    }
    if (base === undefined && name.trim() === '') {
      setError('请填写 MCP 显示名称。');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    let target = base;
    try {
      if (target === undefined) {
        const createdOwnership: ResourceOwnership =
          ownership === 'role' ? { kind: 'role', roleId: role.roleId } : { kind: 'shared' };
        target = await chatApi.createResource({
          kind: 'mcp',
          name: name.trim(),
          description: description.trim(),
          ownership: createdOwnership
        });
        setBase(target);
      }
      const updated = await chatApi.saveMcpDefinition(
        target.resourceId,
        target.revision,
        {
          ...(target.ownership?.kind === 'role'
            ? { roleId: target.ownership.roleId }
            : {}),
          definition: built.definition
        }
      );
      setBase(updated);
      setDirty(false);
      setBindingError(null);
      onDefinitionSaved?.(updated);
      if (mode === 'bind' && onSaveAndBind !== undefined) {
        try {
          await onSaveAndBind(updated);
          onSaved(updated, true);
        } catch (bindError) {
          const message = bindError instanceof Error ? bindError.message : String(bindError);
          setBindingError(message);
          setNotice(
            `MCP 定义已保存（修订 ${updated.revision}），但绑定到当前智能体未完成。`
          );
        }
      } else {
        onSaved(updated);
      }
    } catch (saveError) {
      const message = saveError instanceof Error ? saveError.message : String(saveError);
      setError(message);
      setDirty(true);
      if (saveError instanceof ApiError && saveError.reasonCode === 'revision_conflict') {
        setConflict(true);
      }
      if (target !== undefined) setBase(target);
    } finally {
      setBusy(false);
    }
  };

  const retryBind = async () => {
    if (busy || base === undefined || onSaveAndBind === undefined) return;
    setBusy(true);
    setBindingError(null);
    setNotice(null);
    try {
      await onSaveAndBind(base);
      onSaved(base, true);
    } catch (bindError) {
      const message = bindError instanceof Error ? bindError.message : String(bindError);
      setBindingError(message);
      setNotice(`MCP 定义已保存（修订 ${base.revision}），绑定仍未完成。`);
    } finally {
      setBusy(false);
    }
  };

  const setRows = (key: 'environment' | 'headers', rows: readonly McpValueRow[]) =>
    update({ [key]: rows } as Partial<EditorState>);

  return (
    <Dialog
      title={base === undefined ? '新建 MCP' : '编辑 MCP 定义'}
      description="保存定义只写入 MCP 内容；仅在你选择「保存并绑定」时更新当前智能体的资源绑定。"
      onClose={busy ? () => undefined : onClose}
      busy={busy}
      className="mcp-definition-dialog"
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          {conflict ? (
            <button type="button" className="quiet-button" onClick={() => void refreshBase()} disabled={busy}>
              核对最新修订
            </button>
          ) : null}
          {base === undefined && onSaveAndBind !== undefined ? (
            <>
              <button
                type="button"
                className="quiet-button"
                onClick={() => void save('save')}
                disabled={busy || loading || name.trim() === '' || !dirty}
              >
                仅保存到库
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => void save('bind')}
                disabled={busy || loading || name.trim() === '' || !dirty}
              >
                <Save size={14} aria-hidden="true" />
                {busy ? '正在保存…' : '保存并绑定到当前智能体'}
              </button>
            </>
          ) : bindingError !== null && base !== undefined && onSaveAndBind !== undefined ? (
            <button
              type="button"
              className="primary-button"
              onClick={() => void (dirty ? save('bind') : retryBind())}
              disabled={busy || loading}
            >
              <Save size={14} aria-hidden="true" />
              {busy
                ? dirty
                  ? '正在保存…'
                  : '正在绑定…'
                : dirty
                  ? '保存新修订并绑定'
                  : '重试绑定到当前智能体'}
            </button>
          ) : (
            <button
              type="button"
              className="primary-button"
              onClick={() => void save('save')}
              disabled={busy || loading || (base === undefined && name.trim() === '') || !dirty}
            >
              <Save size={14} aria-hidden="true" />
              {busy ? '正在保存…' : '保存定义'}
            </button>
          )}
        </>
      }
    >
      <div className="config-form">
        {base === undefined ? (
          <>
            <label className="field">
              <span>显示名称</span>
              <input
                value={name}
                autoComplete="off"
                onChange={(event) => {
                  setName(event.target.value);
                  setDirty(true);
                }}
                maxLength={200}
                autoFocus
              />
            </label>
            <label className="field">
              <span>说明（可选）</span>
              <textarea
                value={description}
                autoComplete="off"
                onChange={(event) => {
                  setDescription(event.target.value);
                  setDirty(true);
                }}
                rows={2}
                maxLength={4000}
              />
            </label>
            <div className="field">
              <span>归属</span>
              <StudioSelect<'shared' | 'role'>
                ariaLabel="MCP 归属"
                value={ownership}
                options={[
                  { value: 'shared', label: '共享库', description: '可由多个角色显式挂载' },
                  { value: 'role', label: '当前角色专属', description: '仅当前角色可绑定' }
                ]}
                onChange={(next) => {
                  setOwnership(next);
                  setDirty(true);
                }}
              />
            </div>
          </>
        ) : (
          <div className="skills-created-summary">
            <strong>{base.name || '未命名 MCP'}</strong>
            <span>{base.ownership?.kind === 'role' ? '角色专属' : '共享库'}</span>
            <span>修订 {base.revision}</span>
          </div>
        )}
        {loading ? <p className="config-loading" role="status">正在读取 MCP 定义…</p> : null}
        <div className="segmented mcp-transport-switch" role="group" aria-label="MCP 传输">
          <button
            type="button"
            aria-pressed={state.transport === 'stdio'}
            onClick={() => update({ transport: 'stdio' })}
          >
            stdio
          </button>
          <button
            type="button"
            aria-pressed={state.transport === 'http'}
            onClick={() => update({ transport: 'http' })}
          >
            http
          </button>
        </div>
        <label className="field mcp-enabled">
          <input
            type="checkbox"
            checked={state.enabled}
            onChange={(event) => update({ enabled: event.target.checked })}
          />
          <span>启用这个 MCP（不启动或测试）</span>
        </label>
        {state.transport === 'stdio' ? (
          <>
            <div className="mcp-command-rows">
              <div className="mcp-value-rows__header">
                <span>命令参数（独立参数，不拼 shell）</span>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => update({ command: [...state.command, ''] })}
                >
                  <Plus size={13} aria-hidden="true" />
                  添加参数
                </button>
              </div>
              {state.command.map((arg, index) => (
                <div className="mcp-command-row" key={index}>
                  <input
                    aria-label={`命令参数 ${index + 1}`}
                    value={arg}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) =>
                      update({
                        command: state.command.map((value, commandIndex) =>
                          commandIndex === index ? event.target.value : value
                        )
                      })
                    }
                  />
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`移除命令参数 ${index + 1}`}
                    onClick={() =>
                      update({
                        command: state.command.filter((_, commandIndex) => commandIndex !== index)
                      })
                    }
                    disabled={state.command.length === 1}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
            <label className="field">
              <span>工作目录（可选，绝对路径）</span>
              <div className="path-field-row">
                <input
                  value={state.cwd}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="留空使用默认目录，或 ~/项目目录"
                  onChange={(event) => update({ cwd: event.target.value })}
                />
                <button
                  type="button"
                  className="quiet-button"
                  disabled={busy || cwdBrowsing}
                  onClick={() => void browseCwd()}
                >
                  {cwdBrowsing ? '正在打开…' : '选择目录…'}
                </button>
              </div>
            </label>
            <ValueRows
              label="环境变量"
              rows={state.environment}
              credentials={credentials}
              onChange={(rows) => setRows('environment', rows)}
            />
          </>
        ) : (
          <>
            <label className="field">
              <span>URL</span>
              <input
                value={state.url}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => update({ url: event.target.value })}
                placeholder="http(s)://…"
              />
            </label>
            <ValueRows
              label="Headers"
              rows={state.headers}
              credentials={credentials}
              onChange={(rows) => setRows('headers', rows)}
            />
          </>
        )}
        <p className="config-footnote">
          目前仅支持命令、环境变量、URL 与 Headers；秘密只以凭据引用保存，不进入普通配置或页面回显。
        </p>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        {bindingError ? (
          <p className="form-error" role="alert">
            绑定未完成：{bindingError}
          </p>
        ) : null}
        {notice ? <p className="config-success" role="status">{notice}</p> : null}
      </div>
    </Dialog>
  );
}
