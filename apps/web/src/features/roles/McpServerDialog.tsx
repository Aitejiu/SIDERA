import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Save, Trash2, Zap } from 'lucide-react';

import type {
  CredentialSummary,
  McpDefinition,
  McpProbeResult,
  McpTransport,
  McpValue,
  ResourceOwnership,
  ResourceSummary,
  RoleSummary
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { syncMountedRolesToRevision } from './AssignResourceToAgentsDialog.js';
import {
  MountToAgentsPicker,
  mountFailureMessage,
  mountResourceToRoles
} from './MountToAgentsPicker.js';
import { expandHomeInput } from '../chat/recentWorkspaces.js';

interface ValueRow {
  readonly key: string;
  readonly kind: 'literal' | 'secret';
  readonly value: string;
  readonly credentialId: string;
}

interface FormState {
  readonly transport: McpTransport;
  readonly command: string;
  readonly cwd: string;
  readonly url: string;
  readonly environment: readonly ValueRow[];
  readonly headers: readonly ValueRow[];
}

const BLANK_FORM: FormState = {
  transport: 'stdio',
  command: '',
  cwd: '',
  url: '',
  environment: [],
  headers: []
};

function rowsFromValues(
  values: Readonly<Record<string, McpValue>> | undefined
): ValueRow[] {
  return Object.entries(values ?? {}).map(([key, value]) =>
    value.kind === 'secret'
      ? { key, kind: 'secret', value: '', credentialId: value.credentialId }
      : { key, kind: 'literal', value: value.value, credentialId: '' }
  );
}

function formFromDefinition(definition: McpDefinition): FormState {
  if (definition.transport === 'stdio') {
    return {
      transport: 'stdio',
      command: definition.command.join(' '),
      cwd: definition.cwd ?? '',
      url: '',
      environment: rowsFromValues(definition.environment),
      headers: []
    };
  }
  return {
    transport: 'http',
    command: '',
    cwd: '',
    url: definition.url,
    environment: [],
    headers: rowsFromValues(definition.headers)
  };
}

function valuesFromRows(
  rows: readonly ValueRow[]
): { readonly values?: Readonly<Record<string, McpValue>>; readonly error?: string } {
  const values: Record<string, McpValue> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key === '') {
      if (row.value !== '' || row.credentialId !== '') {
        return { error: '环境变量 / Header 名称不能为空。' };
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

function splitCommand(command: string): string[] {
  const trimmed = command.trim();
  if (trimmed === '') return [];
  return trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((part) =>
    part.replace(/^["']|["']$/g, '')
  ) ?? [];
}

function definitionFromForm(form: FormState): {
  readonly definition?: McpDefinition;
  readonly error?: string;
} {
  if (form.transport === 'stdio') {
    const command = splitCommand(form.command);
    if (command.length === 0) return { error: '请填写启动命令。' };
    const environment = valuesFromRows(form.environment);
    if (environment.error !== undefined) return { error: environment.error };
    return {
      definition: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command,
        ...(form.cwd.trim() === '' ? {} : { cwd: form.cwd.trim() }),
        ...(environment.values === undefined || Object.keys(environment.values).length === 0
          ? {}
          : { environment: environment.values })
      }
    };
  }
  const url = form.url.trim();
  if (url === '') return { error: '请填写 HTTP URL。' };
  const headers = valuesFromRows(form.headers);
  if (headers.error !== undefined) return { error: headers.error };
  return {
    definition: {
      format: 'sidera-mcp-v1',
      transport: 'http',
      enabled: true,
      url,
      ...(headers.values === undefined || Object.keys(headers.values).length === 0
        ? {}
        : { headers: headers.values })
    }
  };
}

function mcpProbeFailureTitle(code: string | undefined): string {
  switch (code) {
    case 'timeout':
      return '连接超时';
    case 'aborted':
      return '连接被中断';
    case 'probe_failed':
      return '连接失败';
    default:
      return '连接失败';
  }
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
  readonly rows: readonly ValueRow[];
  readonly credentials: readonly CredentialSummary[];
  readonly onChange: (rows: readonly ValueRow[]) => void;
}) {
  const usable = credentials.filter(
    (credential) => credential.usage === 'mcp' && credential.status === 'active'
  );
  const update = (index: number, patch: Partial<ValueRow>) => {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  };
  return (
    <div className="mcp-value-rows">
      <div className="mcp-value-rows__header">
        <span>{label}</span>
        <button
          type="button"
          className="quiet-button"
          onClick={() => onChange([...rows, { key: '', kind: 'literal', value: '', credentialId: '' }])}
        >
          <Plus size={13} aria-hidden="true" />
          添加
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="config-muted-block">没有{label}。</p>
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
                  { value: 'literal', label: '明文值' },
                  { value: 'secret', label: '受控密钥' }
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
        秘密只以受控凭据引用保存，不会写入普通配置或在页面回显明文。
      </p>
    </div>
  );
}

export interface McpServerDialogResult {
  readonly resources: readonly ResourceSummary[];
  readonly syncWarning?: string;
}

interface McpServerDialogProps {
  readonly role?: RoleSummary;
  readonly roles?: readonly RoleSummary[];
  readonly resource?: ResourceSummary;
  readonly credentials: readonly CredentialSummary[];
  readonly onRolesChanged?: () => void;
  readonly onClose: () => void;
  readonly onSaved: (result: McpServerDialogResult) => void;
}

interface JsonProbeState {
  readonly busy: boolean;
  readonly result?: McpProbeResult;
}

function jsonErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLocaleLowerCase();
  if (lower.includes('not valid json')) {
    return 'JSON 语法不正确，请检查括号、引号或末尾逗号。';
  }
  if (
    lower.includes('must contain at least one mcp server') ||
    lower.includes('no mcpservers') ||
    lower.includes('top-level server mapping')
  ) {
    return 'mcpServers 中至少需要包含一个服务配置。';
  }
  if (lower.includes('mcp json must be an object')) {
    return 'JSON 顶层必须是对象，例如 {"mcpServers": {...}}。';
  }
  const serverObject = /^MCP server '(.+)' must be an object$/i.exec(raw);
  if (serverObject !== null) {
    return `MCP 服务「${serverObject[1]}」的配置必须是对象。`;
  }
  const serverInvalid = /^MCP server '(.+)' is invalid$/i.exec(raw);
  if (serverInvalid !== null) {
    return `MCP 服务「${serverInvalid[1]}」配置不完整，请提供有效的 command 或 http url。`;
  }
  if (
    lower.includes('environment must be an object') ||
    lower.includes('headers must be an object')
  ) {
    return '环境变量或请求头配置必须是键值对象。';
  }
  if (lower.includes('non-empty string')) {
    return '请粘贴完整的 MCP JSON 配置。';
  }
  return raw;
}

export function McpServerDialog({
  role,
  roles = [],
  resource,
  credentials,
  onRolesChanged,
  onClose,
  onSaved
}: McpServerDialogProps) {
  const editing = resource !== undefined;
  const [tab, setTab] = useState<'form' | 'json'>('form');
  const [name, setName] = useState(resource?.name ?? '');
  const [form, setForm] = useState<FormState>(BLANK_FORM);
  const [jsonText, setJsonText] = useState('');
  const jsonEditorRef = useRef<HTMLTextAreaElement>(null);
  const [jsonServers, setJsonServers] = useState<
    readonly { name: string; definition: McpDefinition }[] | null
  >(null);
  const [loading, setLoading] = useState(editing);
  const [busy, setBusy] = useState(false);
  const [cwdBrowsing, setCwdBrowsing] = useState(false);
  const [probeBusy, setProbeBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [probe, setProbe] = useState<McpProbeResult | null>(null);
  const [mountRoleIds, setMountRoleIds] = useState<ReadonlySet<string>>(new Set());
  const mcpCredentialOptions = useMemo(
    () =>
      credentials.filter(
        (credential) => credential.usage === 'mcp' && credential.status === 'active'
      ),
    [credentials]
  );
  const [jsonPreview, setJsonPreview] = useState<
    readonly { name: string; definition: McpDefinition }[] | null
  >(null);
  const [jsonPreviewError, setJsonPreviewError] = useState<string | null>(null);
  const [jsonPreviewBusy, setJsonPreviewBusy] = useState(false);
  const [jsonProbeResults, setJsonProbeResults] = useState<
    Readonly<Record<number, JsonProbeState>>
  >({});
  const [probeProgress, setProbeProgress] = useState<{ done: number; total: number } | null>(null);
  const request = useRef(0);
  const previewRequest = useRef(0);
  const probeAbortRef = useRef<AbortController | null>(null);
  const latestResourceRef = useRef<ResourceSummary | null>(resource ?? null);

  useEffect(() => {
    if (resource === undefined) return;
    const current = latestResourceRef.current;
    if (
      current === null ||
      current.resourceId !== resource.resourceId ||
      resource.revision > current.revision
    ) {
      latestResourceRef.current = resource;
    }
  }, [resource]);

  useEffect(
    () => () => {
      probeAbortRef.current?.abort();
    },
    []
  );

  useEffect(() => {
    if (resource === undefined) return;
    if (resource.missing.includes('body') || resource.package === undefined) {
      setLoading(false);
      return;
    }
    const requestId = ++request.current;
    const roleId = resource.ownership?.kind === 'role' ? resource.ownership.roleId : undefined;
    setLoading(true);
    void chatApi
      .getMcpDefinition(resource.resourceId, resource.revision, roleId)
      .then((read) => {
        if (requestId !== request.current) return;
        setForm(formFromDefinition(read.definition));
        setName(resource.name);
      })
      .catch((readError) => {
        if (requestId !== request.current) return;
        if (
          readError instanceof ApiError &&
          readError.reasonCode === 'resource_package_missing'
        ) {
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

  const currentDefinition = useMemo(() => definitionFromForm(form), [form]);

  useEffect(() => {
    if (tab !== 'json' || jsonText.trim() === '') {
      previewRequest.current += 1;
      setJsonPreviewBusy(false);
      setJsonPreviewError(null);
      if (jsonText.trim() === '') setJsonPreview(null);
      return;
    }
    const requestId = ++previewRequest.current;
    setJsonPreviewBusy(true);
    setJsonPreviewError(null);
    const timer = window.setTimeout(() => {
      void chatApi
        .parseMcpJson({
          json: jsonText,
          ...(name.trim() === '' ? {} : { fallbackName: name.trim() })
        })
        .then((parsed) => {
          if (requestId !== previewRequest.current) return;
          setError(null);
          if (editing && parsed.servers.length !== 1) {
            setJsonPreview(null);
            setJsonServers(null);
            setJsonPreviewError('编辑现有 MCP 服务时，JSON 中只能包含一个服务配置。');
            return;
          }
          const servers = parsed.servers.map((server) => ({
            name: server.name,
            definition: server.definition
          }));
          setJsonPreview(servers);
          setJsonServers(servers);
        })
        .catch((error) => {
          if (requestId !== previewRequest.current) return;
          setJsonPreview(null);
          setJsonPreviewError(jsonErrorMessage(error));
        })
        .finally(() => {
          if (requestId === previewRequest.current) setJsonPreviewBusy(false);
        });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      previewRequest.current += 1;
    };
  }, [editing, jsonText, name, tab]);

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
      const candidate = form.cwd.trim();
      const result = await chatApi.pickSystemPath({
        mode: 'directory',
        prompt: '选择 MCP 服务工作目录',
        ...(candidate.startsWith('/') ? { defaultPath: candidate } : {}),
        authorizeWorkspace: false
      });
      if (!result.cancelled && result.path !== null) {
        setForm((current) => ({ ...current, cwd: result.path! }));
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : String(pickError));
    } finally {
      setCwdBrowsing(false);
    }
  };

  const buildEntries = async (): Promise<
    readonly { name: string; definition: McpDefinition }[]
  > => {
    if (tab === 'form') {
      const cwd = await expandCwd(form.cwd);
      const built = definitionFromForm(cwd === form.cwd ? form : { ...form, cwd });
      if (built.definition === undefined) {
        throw new Error(built.error ?? 'MCP 配置不完整。');
      }
      if (name.trim() === '') throw new Error('请填写 MCP 服务名称。');
      if (!editing && jsonServers !== null && jsonServers.length > 1) {
        return [
          { name: name.trim(), definition: built.definition },
          ...jsonServers.slice(1)
        ];
      }
      return [{ name: name.trim(), definition: built.definition }];
    }
    const parsed = await chatApi.parseMcpJson({
        json: jsonText,
        ...(name.trim() === '' ? {} : { fallbackName: name.trim() })
      });
      if (editing && parsed.servers.length !== 1) {
        throw new Error('编辑现有 MCP 服务时，JSON 中只能包含一个服务配置。');
      }
      return parsed.servers.map((server) => ({
        name: server.name,
        definition: server.definition
      }));
  };

  const probeDraft = async () => {
    if (probeBusy || busy) return;
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeBusy(true);
    setError(null);
    setProbe(null);
    setJsonProbeResults({});
    setProbeProgress(null);
    try {
      const entries = await buildEntries();
      if (entries.length === 0) throw new Error('没有可测试的 MCP 配置。');
      if (entries.length > 1) {
        setJsonPreview(entries);
        setJsonServers(entries);
        setJsonPreviewError(null);
        const results: Record<number, JsonProbeState> = {};
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]!;
          setProbeProgress({ done: index, total: entries.length });
          results[index] = { busy: true };
          setJsonProbeResults({ ...results });
          try {
            results[index] = {
              busy: false,
              result: await chatApi.probeMcp(
                { definition: entry.definition, timeoutMs: 12_000 },
                controller.signal
              )
            };
          } catch (probeError) {
            results[index] = {
              busy: false,
              result: {
                ok: false,
                transport: entry.definition.transport,
                latencyMs: 0,
                tools: [],
                error: {
                  code: 'probe_failed',
                  message:
                    probeError instanceof Error ? probeError.message : String(probeError)
                }
              }
            };
          }
          if (controller.signal.aborted) return;
          setJsonProbeResults({ ...results });
        }
        setProbeProgress({ done: entries.length, total: entries.length });
        return;
      }
      const first = entries[0]!;
      const result = await chatApi.probeMcp(
        { definition: first.definition, timeoutMs: 12_000 },
        controller.signal
      );
      if (controller.signal.aborted) return;
      setProbe(result);
    } catch (probeError) {
      if (controller.signal.aborted) return;
      setError(jsonErrorMessage(probeError));
    } finally {
      if (probeAbortRef.current === controller) probeAbortRef.current = null;
      setProbeBusy(false);
    }
  };

  const close = () => {
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    onClose();
  };

  const saveResourceDefinition = async (
    target: ResourceSummary,
    definition: McpDefinition
  ): Promise<ResourceSummary> => {
    const roleId = target.ownership?.kind === 'role' ? target.ownership.roleId : undefined;
    try {
      return await chatApi.saveMcpDefinition(target.resourceId, target.revision, {
        ...(roleId === undefined ? {} : { roleId }),
        definition
      });
    } catch (saveError) {
      if (saveError instanceof ApiError && saveError.reasonCode === 'revision_conflict') {
        const latest = await chatApi.getResource(target.resourceId);
        return chatApi.saveMcpDefinition(latest.resourceId, latest.revision, {
          ...(latest.ownership?.kind === 'role' ? { roleId: latest.ownership.roleId } : {}),
          definition
        });
      }
      throw saveError;
    }
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    let syncWarning: string | undefined;
    try {
      const entries = await buildEntries();
      if (entries.length === 0) throw new Error('没有可保存的 MCP 配置。');
      const firstEntry = entries[0]!;
      const nextName = firstEntry.name.trim();
      if (nextName !== name.trim()) setName(nextName);
      const saved: ResourceSummary[] = [];
      if (editing && latestResourceRef.current !== null) {
        let target = latestResourceRef.current;
        if (nextName !== '' && nextName !== target.name) {
          try {
            target = await chatApi.updateResource(target.resourceId, target.revision, {
              name: nextName
            });
          } catch (renameError) {
            if (
              renameError instanceof ApiError &&
              renameError.reasonCode === 'revision_conflict'
            ) {
              const latest = await chatApi.getResource(target.resourceId);
              target = await chatApi.updateResource(latest.resourceId, latest.revision, {
                name: nextName
              });
            } else {
              throw renameError;
            }
          }
          latestResourceRef.current = target;
        }
        const savedResource = await saveResourceDefinition(target, firstEntry.definition);
        latestResourceRef.current = savedResource;
        saved.push(savedResource);
        if (roles.length > 0) {
          const syncRoles =
            role === undefined
              ? roles
              : roles.filter((item) => item.roleId !== role.roleId);
          if (syncRoles.length > 0) {
            try {
              await syncMountedRolesToRevision(
                savedResource.resourceId,
                savedResource.revision,
                syncRoles
              );
            } catch {
              syncWarning =
                'MCP 服务已保存，但部分已挂载智能体未能自动升级到最新修订，请刷新或重新分配。';
            }
          }
        }
      } else {
        for (const entry of entries) {
          const ownership: ResourceOwnership = { kind: 'shared' };
          const created = await chatApi.createResource({
            kind: 'mcp',
            name: entry.name,
            description: '',
            ownership
          });
          saved.push(await saveResourceDefinition(created, entry.definition));
        }
        if (role === undefined && mountRoleIds.size > 0) {
          for (const resource of saved) {
            const mounted = await mountResourceToRoles(
              { resourceId: resource.resourceId, revision: resource.revision },
              [...mountRoleIds],
              roles
            );
            const warning = mountFailureMessage(mounted);
            if (warning !== null) {
              syncWarning = syncWarning === undefined ? warning : `${syncWarning} ${warning}`;
            }
          }
          onRolesChanged?.();
        }
      }
      onSaved({
        resources: saved,
        ...(syncWarning === undefined ? {} : { syncWarning })
      });
    } catch (saveError) {
      setError(jsonErrorMessage(saveError));
    } finally {
      setBusy(false);
    }
  };

  const insertSecretReference = (credentialId: string) => {
    const snippet = `{\"$secret\": \"${credentialId}\"}`;
    const editor = jsonEditorRef.current;
    const start = editor?.selectionStart ?? jsonText.length;
    const end = editor?.selectionEnd ?? start;
    const next = `${jsonText.slice(0, start)}${snippet}${jsonText.slice(end)}`;
    setJsonText(next);
    setJsonServers(null);
    setJsonPreview(null);
    setJsonPreviewError(null);
    setJsonProbeResults({});
    setError(null);
    setNotice(null);
    window.requestAnimationFrame(() => {
      const target = jsonEditorRef.current;
      if (target === null) return;
      target.focus();
      const caret = start + snippet.length;
      target.setSelectionRange(caret, caret);
    });
  };

  const switchToJson = async () => {
    if (tab === 'json') return;
    setError(null);
    setNotice(null);
    setJsonPreview(null);
    setJsonProbeResults({});
    setJsonPreviewError(null);
    if (currentDefinition.definition === undefined) {
      setJsonServers(null);
      setTab('json');
      return;
    }
    try {
      const formatted = await chatApi.formatMcpJson({
        servers: [{ name: name.trim() || 'mcp-server', definition: currentDefinition.definition }]
      });
      setJsonText(formatted.json);
      setJsonServers(null);
      setTab('json');
    } catch {
      setJsonServers(null);
      setTab('json');
    }
  };

  const switchToForm = async () => {
    if (tab === 'form') return;
    setError(null);
    setNotice(null);
    try {
      const parsed = await chatApi.parseMcpJson({
        json: jsonText,
        ...(name.trim() === '' ? {} : { fallbackName: name.trim() })
      });
      if (parsed.servers.length === 0) throw new Error('JSON 中没有可用的 MCP server。');
      if (editing && parsed.servers.length !== 1) {
        throw new Error('编辑现有 MCP 服务时，JSON 中只能包含一个服务配置。');
      }
      const servers = parsed.servers.map((server) => ({
        name: server.name,
        definition: server.definition
      }));
      setJsonServers(servers);
      setJsonPreview(servers.length > 1 ? servers : null);
      setError(null);
      setName(parsed.servers[0]!.name);
      setForm(formFromDefinition(parsed.servers[0]!.definition));
      setTab('form');
      if (parsed.servers.length > 1) {
        setNotice(`已解析 ${parsed.servers.length} 个 MCP server；保存时会全部创建并挂载。`);
      }
    } catch (parseError) {
      setError(null);
      setJsonPreviewError(jsonErrorMessage(parseError));
    }
  };

  const jsonBlocked =
    tab === 'json' && (jsonText.trim() === '' || jsonPreviewError !== null);

  return (
    <Dialog
      title={editing ? `编辑 ${resource?.name ?? 'MCP 服务'}` : '添加 MCP 服务'}
      description="支持表单与标准 JSON 互转；保存前可以当场测试连接。"
      onClose={busy ? () => undefined : close}
      busy={busy}
      className="mcp-server-dialog"
      footer={
        <>
          <button
            type="button"
            className="quiet-button mcp-server-dialog__probe"
            disabled={busy || probeBusy || loading || jsonBlocked}
            onClick={() => void probeDraft()}
          >
            <Zap size={14} aria-hidden="true" />
            {probeBusy && probeProgress !== null
              ? `正在测试 ${probeProgress.done} / ${probeProgress.total}…`
              : probeBusy
                ? '正在测试…'
                : '测试连接'}
          </button>
          <button type="button" className="quiet-button" onClick={close} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy || probeBusy || loading || jsonBlocked}
            onClick={() => void save()}
          >
            <Save size={14} aria-hidden="true" />
            {busy
              ? '正在保存…'
              : role === undefined
                ? '保存'
                : '保存并挂载'}
          </button>
        </>
      }
    >
      <div className="segmented" role="tablist" aria-label="MCP 配置方式">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'form'}
          onClick={() => void switchToForm()}
        >
          表单配置
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'json'}
          onClick={() => void switchToJson()}
        >
          JSON 配置
        </button>
      </div>

          {!editing ? (
            <div className="mcp-templates" role="group" aria-label="常用模板">
              <span className="config-subline">常用模板</span>
              <div className="mcp-templates__pills">
                {[
                  {
                    label: '本地文件系统',
                    apply: () =>
                      setForm((current) => ({
                        ...current,
                        transport: 'stdio',
                        command: 'npx -y @modelcontextprotocol/server-filesystem /替换为目录路径',
                        cwd: '',
                        url: ''
                      }))
                  },
                  {
                    label: 'Git 仓库工具',
                    apply: () =>
                      setForm((current) => ({
                        ...current,
                        transport: 'stdio',
                        command: 'uvx mcp-server-git --repository /替换为仓库路径',
                        cwd: '',
                        url: ''
                      }))
                  },
                  {
                    label: '网页抓取 Fetch',
                    apply: () =>
                      setForm((current) => ({
                        ...current,
                        transport: 'stdio',
                        command: 'uvx mcp-server-fetch',
                        cwd: '',
                        url: ''
                      }))
                  },
                  {
                    label: '远程 HTTP 服务',
                    apply: () =>
                      setForm((current) => ({
                        ...current,
                        transport: 'http',
                        command: '',
                        cwd: '',
                        url: 'https://example.com/mcp'
                      }))
                  }
                ].map((template) => (
                  <button
                    key={template.label}
                    type="button"
                    className="quiet-button"
                    onClick={() => {
                      setTab('form');
                      setJsonServers(null);
                      setJsonPreview(null);
                      setJsonPreviewError(null);
                      template.apply();
                    }}
                  >
                    {template.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
      {loading ? (
        <p className="config-loading" role="status">正在读取 MCP 定义…</p>
      ) : tab === 'form' ? (
        <div className="config-form">
          <label className="field">
            <span>服务名称</span>
            <input
              value={name}
              maxLength={200}
              autoComplete="off"
              placeholder="例如：filesystem"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <div className="field">
            <span>传输协议</span>
            <div className="segmented" role="group" aria-label="传输方式">
              <button
                type="button"
                aria-pressed={form.transport === 'stdio'}
                onClick={() => setForm((current) => ({ ...current, transport: 'stdio' }))}
              >
                STDIO
              </button>
              <button
                type="button"
                aria-pressed={form.transport === 'http'}
                onClick={() => setForm((current) => ({ ...current, transport: 'http' }))}
              >
                HTTP
              </button>
            </div>
          </div>
          {form.transport === 'stdio' ? (
            <>
              <label className="field">
                <span>启动命令</span>
                <input
                  value={form.command}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="npx -y @modelcontextprotocol/server-filesystem ."
                  onChange={(event) =>
                    setForm((current) => ({ ...current, command: event.target.value }))
                  }
                />
              </label>
              <label className="field">
                <span>工作目录（可选）</span>
                <div className="path-field-row">
                  <input
                    value={form.cwd}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="留空使用默认目录，或 ~/项目目录"
                    onChange={(event) =>
                      setForm((current) => ({ ...current, cwd: event.target.value }))
                    }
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
                rows={form.environment}
                credentials={credentials}
                onChange={(rows) => setForm((current) => ({ ...current, environment: rows }))}
              />
            </>
          ) : (
            <>
              <label className="field">
                <span>URL</span>
                <input
                  value={form.url}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.com/mcp"
                  onChange={(event) =>
                    setForm((current) => ({ ...current, url: event.target.value }))
                  }
                />
              </label>
              <ValueRows
                label="Headers"
                rows={form.headers}
                credentials={credentials}
                onChange={(rows) => setForm((current) => ({ ...current, headers: rows }))}
              />
            </>
          )}
        </div>
      ) : (
        <div className="config-form">
          {mcpCredentialOptions.length > 0 ? (
            <div className="mcp-json-secret-row" role="group" aria-label="插入凭据引用">
              <span>插入凭据引用：</span>
              {mcpCredentialOptions.map((credential) => (
                <button
                  key={credential.credentialId}
                  type="button"
                  className="quiet-button"
                  onClick={() => insertSecretReference(credential.credentialId)}
                >
                  {credential.alias} (V{credential.version})
                </button>
              ))}
            </div>
          ) : null}
          <label className="field">
            <span>标准 JSON 配置</span>
            <textarea
              ref={jsonEditorRef}
              className="mcp-json-editor"
              value={jsonText}
              spellCheck={false}
              rows={16}
              aria-label="MCP JSON 配置"
              placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]\n    }\n  }\n}'}
              onChange={(event) => {
                setJsonText(event.target.value);
                setJsonServers(null);
                setJsonPreview(null);
                setJsonPreviewError(null);
                setJsonProbeResults({});
                setError(null);
                setNotice(null);
              }}
            />
          </label>
          {jsonPreviewBusy && jsonPreview === null ? (
            <p className="config-subline" role="status">正在解析 JSON 服务…</p>
          ) : null}
          {jsonPreviewError !== null ? (
            <p className="form-error" role="status">
              {jsonPreviewError}
            </p>
          ) : null}
          <p className="config-footnote">
            支持标准 <code>{'{"mcpServers": {...}}'}</code> 与 OpenCode <code>{'{"mcp": {...}}'}</code> 格式；
            {'{"$secret":"<credentialId>"}'} 会无损转换为受控密钥引用。
          </p>
        </div>
      )}

          {!editing && role === undefined && roles.length > 0 ? (
            <MountToAgentsPicker
              roles={roles}
              selected={mountRoleIds}
              onChange={setMountRoleIds}
            />
          ) : null}
      {!editing && jsonPreview !== null && jsonPreview.length > 1 ? (
        <section className="mcp-json-preview" aria-label="已识别 MCP 服务">
          <header className="mcp-json-preview__header">
            <strong>已识别 {jsonPreview.length} 个 MCP 服务</strong>
            <span className="config-subline">保存时会一次性创建并返回全部服务。</span>
          </header>
          <ul className="mcp-json-preview__list">
            {jsonPreview.map((server, index) => {
              const result = jsonProbeResults[index];
              const summary =
                server.definition.transport === 'stdio'
                  ? server.definition.command.join(' ')
                  : server.definition.url;
              return (
                <li key={`${server.name}:${index}`}>
                  <span
                    className={`mcp-transport-badge mcp-transport-badge--${server.definition.transport}`}
                  >
                    {server.definition.transport.toUpperCase()}
                  </span>
                  <span className="mcp-json-preview__body">
                    <strong>{server.name}</strong>
                    <code title={summary}>{summary}</code>
                  </span>
                  <span className="mcp-json-preview__result">
                    {result?.busy === true ? (
                      '测试中…'
                    ) : result?.result !== undefined ? (
                      result.result.ok ? (
                        <span className="is-ok">
                          ✓ {result.result.tools.length} 个工具 · {result.result.latencyMs} ms
                        </span>
                      ) : (
                        <span className="is-error">
                          {mcpProbeFailureTitle(result.result.error?.code)}：
                          {result.result.error?.message ?? '未知错误'}
                        </span>
                      )
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {probe !== null ? (
        <div
          className={`mcp-probe-result${probe.ok ? ' is-ok' : ' is-error'}`}
          role="status"
        >
          {probe.ok ? (
            <>
              <strong>✓ {probe.tools.length} 个工具可用</strong>
              <span className="config-subline">
                {probe.transport.toUpperCase()} · {probe.latencyMs} ms
                {probe.serverInfo?.name ? ` · ${probe.serverInfo.name}` : ''}
              </span>
              {probe.tools.length > 0 ? (
                <details>
                  <summary>查看工具清单</summary>
                  <ul>
                    {probe.tools.map((tool) => (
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
              <strong>{mcpProbeFailureTitle(probe.error?.code)}</strong>
              <span className="config-subline">{probe.error?.message ?? '未知错误'}</span>
            </>
          )}
        </div>
      ) : null}

      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {notice ? <p className="config-success" role="status">{notice}</p> : null}
      <p className="config-subline">
        {role === undefined ? '保存后可分配给任意智能体使用。' : `${role.name} · 保存后立即挂载到当前智能体。`}
      </p>
    </Dialog>
  );
}
