import { useEffect, useMemo, useState } from 'react';
import {
  Brain,
  Clipboard,
  Gem,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldOff,
  Search,
  Sparkles,
  Zap
} from 'lucide-react';

import type {
  CredentialSummary,
  CredentialUsage,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { MemoryConnectionsPanel } from './MemoryConnectionsPanel.js';
import { ConnectionsMcpPanel } from './ConnectionsMcpPanel.js';
import {
  STANDARD_CREDENTIAL_PROVIDERS,
  compatibleRuntimeBrandsForProvider
} from '../runtimes/runtimeCatalog.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';

interface ConnectionsPageProps {
  readonly credentials: readonly CredentialSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly configsError?: string | null;
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onChanged: () => void;
  readonly onMemoryChanged?: () => void;
  readonly onRolesChanged?: () => void;
  readonly onOpenRuntimes?: () => void;
  readonly roles?: readonly RoleSummary[];
  readonly rolesLoading?: boolean;
  readonly rolesError?: string | null;
  readonly resources?: readonly ResourceSummary[];
  readonly resourcesError?: string | null;
  readonly onReloadResources?: () => void;
}

type DialogState =
  | { readonly kind: 'create' }
  | { readonly kind: 'rotate'; readonly credential: CredentialSummary }
  | { readonly kind: 'revoke'; readonly credential: CredentialSummary };

interface CredentialFailureRef {
  readonly credentialId: string;
  readonly version: number;
  readonly currentVersion?: number;
  readonly failureCode?: string;
}

function credentialFailureRef(
  error: unknown,
  expectedId?: string
): CredentialFailureRef | null {
  if (!(error instanceof ApiError)) return null;
  const details = error.details;
  const rawId = details?.credentialId;
  const id =
    typeof rawId === 'string'
      ? rawId
      : details?.kind === 'Credential' && typeof details?.id === 'string'
        ? details.id
        : undefined;
  const version =
    typeof details?.version === 'number'
      ? details.version
      : typeof details?.currentRevision === 'number'
        ? details.currentRevision
        : undefined;
  if (id === undefined || version === undefined) return null;
  if (expectedId !== undefined && id !== expectedId) return null;
  return {
    credentialId: id,
    version,
    ...(typeof details?.currentRevision === 'number'
      ? { currentVersion: details.currentRevision }
      : {}),
    ...(typeof details?.failureCode === 'string' ? { failureCode: details.failureCode } : {})
  };
}

function credentialFailureText(code: string | undefined): string {
  if (code === undefined) return '原因未确认';
  if (code.includes('locked')) return '本机密钥存储已锁定';
  if (code.includes('unavailable')) return '本机密钥存储不可用';
  if (code.includes('unknown')) return '写入结果未知';
  return '凭据写入失败，请核对或轮换';
}

function credentialTone(status: CredentialSummary['status']): StatusTone {
  if (status === 'active') return 'complete';
  if (status === 'failed') return 'blocked';
  if (status === 'pending') return 'attention';
  return 'neutral';
}

function usageLabel(
  credential: CredentialSummary,
  configs: readonly RuntimeConfigSummary[]
): { used: RuntimeConfigSummary[] } {
  return {
    used: configs.filter((config) => config.credentialIds.includes(credential.credentialId))
  };
}

const PROVIDER_DISPLAY: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  google: 'Gemini',
  openrouter: 'OpenRouter',
  xai: 'xAI',
  kimi: 'Kimi',
  qwen: 'Qwen',
  dashscope: 'DashScope',
  mistral: 'Mistral',
  groq: 'Groq'
};

function credentialProviderLabel(credential: CredentialSummary): string {
  if (credential.usage === 'mcp') return 'MCP 专属密钥';
  if (credential.providerId === undefined) return '通用密钥';
  return (
    PROVIDER_DISPLAY[credential.providerId.toLowerCase()] ??
    credential.providerId
  );
}

function credentialProviderTone(credential: CredentialSummary): string {
  if (credential.usage === 'mcp') return 'mcp';
  return credential.providerId?.toLowerCase() ?? 'generic';
}

function CredentialProviderIcon({
  credential
}: {
  readonly credential: CredentialSummary;
}) {
  if (credential.usage === 'mcp') return <Zap size={14} aria-hidden="true" />;
  switch (credential.providerId?.toLowerCase()) {
    case 'openai':
      return <Sparkles size={14} aria-hidden="true" />;
    case 'anthropic':
      return <Brain size={14} aria-hidden="true" />;
    case 'deepseek':
      return <Brain size={14} aria-hidden="true" />;
    case 'google':
      return <Gem size={14} aria-hidden="true" />;
    default:
      return <KeyRound size={14} aria-hidden="true" />;
  }
}

function credentialStorageLabel(credential: CredentialSummary): string {
  if (credential.source === 'macos_keychain' || credential.source === 'linux_secret_service') {
    return '系统钥匙串加密保护';
  }
  if (credential.source === 'native_account') return '本机 CLI 账号';
  return '本机凭据存储';
}

function credentialStatusLabel(credential: CredentialSummary): string {
  if (credential.status === 'active') return '可用';
  if (credential.status === 'failed') return '异常';
  if (credential.status === 'pending') return '待确认';
  return '已吊销';
}

function connectionView(): 'credentials' | 'memory' | 'mcp' {
  const raw = new URLSearchParams(window.location.search).get('view');
  if (raw === 'memory') return 'memory';
  if (raw === 'credentials') return 'credentials';
  return 'mcp';
}

export function ConnectionsPage({
  credentials,
  configs,
  configsError = null,
  runtimes = [],
  runtimePreferences = {},
  loading,
  error,
  onRetry,
  onChanged,
  onMemoryChanged,
  onRolesChanged,
  onOpenRuntimes: _onOpenRuntimes,
  roles,
  rolesLoading = false,
  rolesError = null,
  resources = [],
  resourcesError = null,
  onReloadResources
}: ConnectionsPageProps) {
  const [view, setView] = useState<'credentials' | 'memory' | 'mcp'>(connectionView);
  const [scope, setScope] = useState<'current' | 'revoked'>('current');
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [mcpCreateRequest, setMcpCreateRequest] = useState(0);
  const [memoryCreateRequest, setMemoryCreateRequest] = useState(0);
  const [memoryRefreshRequest, setMemoryRefreshRequest] = useState(0);

  useEffect(() => {
    const sync = () => setView(connectionView());
    window.addEventListener('popstate', sync);
    window.addEventListener('sidera:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('sidera:navigate', sync);
    };
  }, []);

  const selectView = (next: 'credentials' | 'memory' | 'mcp') => {
    setView(next);
    const target =
      next === 'memory'
        ? '/connections?view=memory'
        : next === 'credentials'
          ? '/connections?view=credentials'
          : '/connections';
    if (`${window.location.pathname}${window.location.search}` !== target) {
      window.history.pushState({}, '', target);
    }
  };

  const refreshAll = () => {
    onRetry();
    onReloadResources?.();
    setMemoryRefreshRequest((current) => current + 1);
  };

  const current = useMemo(() => credentials.filter((item) => item.status !== 'revoked'), [credentials]);
  const revoked = useMemo(() => credentials.filter((item) => item.status === 'revoked'), [credentials]);
  const scoped = scope === 'revoked' ? revoked : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((credential) =>
            [
              credential.alias,
              credential.source,
              credential.status,
              credential.providerId ?? '',
              credentialProviderLabel(credential)
            ].some((value) => value.toLocaleLowerCase().includes(query))
          ),
    [query, scoped]
  );

  return (
    <section className="config-page connections-sheet-wrap" aria-labelledby="connections-title">
      <PageHeader
        title="连接与凭据"
        {...(view === 'credentials' ? { count: credentials.length } : {})}
        description={view === 'memory'
          ? '为智能体配置可跨对话持久保留的本机长期记忆库，支持随时查看、搜索或手动增删。'
          : view === 'mcp'
            ? '集中管理本地与远程 MCP 工具服务，支持一键测试连通性并分配给智能体。'
            : '管理独立供应商 API Key 或 MCP 专属密钥；本机 CLI 已在终端登录的账号无需在此重复录入。'}
        actions={
          <>
            <button type="button" className="quiet-button" onClick={refreshAll} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
            {view === 'mcp' ? (
              <button
                type="button"
                className="primary-button"
                onClick={() => setMcpCreateRequest((current) => current + 1)}
              >
                <Plus size={14} aria-hidden="true" />
                添加 MCP 服务
              </button>
            ) : view === 'memory' ? (
              <button
                type="button"
                className="primary-button"
                data-memory-action="create"
                onClick={() => setMemoryCreateRequest((current) => current + 1)}
              >
                <Plus size={14} aria-hidden="true" />
                新建记忆连接
              </button>
            ) : (
              <button
                type="button"
                className="primary-button"
                data-credential-action="create"
                onClick={() => setDialog({ kind: 'create' })}
              >
                <Plus size={14} aria-hidden="true" />
                新建密钥
              </button>
            )}
          </>
        }
      />

      <div className="segmented connections-view-tabs" role="tablist" aria-label="连接类型">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'mcp'}
          data-connections-view="mcp"
          onClick={() => selectView('mcp')}
        >
          MCP 服务
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'credentials'}
          data-connections-view="credentials"
          onClick={() => selectView('credentials')}
        >
          API 密钥
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'memory'}
          data-connections-view="memory"
          onClick={() => selectView('memory')}
        >
          记忆连接
        </button>
      </div>

      {view === 'memory' ? (
        <MemoryConnectionsPanel
          roles={roles}
          rolesLoading={rolesLoading}
          rolesError={rolesError}
          configs={configs}
          runtimes={runtimes}
          createRequest={memoryCreateRequest}
          refreshRequest={memoryRefreshRequest}
          onChanged={onMemoryChanged}
          {...(onRolesChanged === undefined ? {} : { onRolesChanged })}
        />
      ) : view === 'mcp' ? (
        <ConnectionsMcpPanel
          resources={resources}
          resourcesError={resourcesError}
          credentials={credentials}
          roles={roles}
          rolesLoading={rolesLoading}
          rolesError={rolesError}
          createRequest={mcpCreateRequest}
          {...(onReloadResources === undefined ? {} : { onReloadResources })}
          {...(onRolesChanged === undefined ? {} : { onRolesChanged })}
        />
      ) : (
        <>
        <div className="config-toolbar">
          <label className="config-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索连接"
              placeholder="搜索密钥别名或供应商…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <div className="segmented" role="group" aria-label="凭据范围">
            <button type="button" aria-pressed={scope === 'current'} onClick={() => setScope('current')}>
              当前 <span>{current.length}</span>
            </button>
            <button type="button" aria-pressed={scope === 'revoked'} onClick={() => setScope('revoked')}>
              已吊销 <span>{revoked.length}</span>
            </button>
          </div>
        </div>

        {actionError ? <ErrorNotice message={actionError} /> : null}
        {actionNotice !== null ? (
          <p className="config-success" role="status">
            {actionNotice}
          </p>
        ) : null}
        {loading ? (
          <LoadingState label="正在读取密钥列表…" />
        ) : error ? (
          <ErrorNotice message={error} onRetry={onRetry} />
        ) : visible.length === 0 ? (
          query !== '' ? (
            <EmptyState
              title="没有匹配的密钥"
              description={`没有密钥匹配 “${search.trim()}”。`}
              action={
                <button type="button" className="quiet-button" onClick={() => setSearch('')}>清除搜索</button>
              }
            />
          ) : scope === 'revoked' ? (
            <EmptyState title="还没有已吊销密钥" description="吊销后的密钥引用会出现在这里。" />
          ) : (
            <EmptyState
              title="还没有密钥"
              description="创建第一个本机密钥；这不会读取 Native 账号，也不会调用模型。"
              action={
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => setDialog({ kind: 'create' })}
                >
                  <Plus size={14} aria-hidden="true" />
                  创建第一个密钥
                </button>
              }
            />
          )
        ) : (
          <div className="connections-credential-list" role="list" aria-label="API 密钥列表">
            {visible.map((credential) => {
              const usage = usageLabel(credential, configs);
              const mcpRefs = resources.filter(
                (resource) =>
                  resource.kind === 'mcp' &&
                  !resource.archived &&
                  resource.package !== undefined &&
                  'credentialIds' in resource.package &&
                  resource.package.credentialIds.includes(credential.credentialId)
              ).length;
              const referenceCount = usage.used.length + mcpRefs;
              return (
                <div
                  key={credential.credentialId}
                  className="connections-credential-row"
                  role="listitem"
                >
                  <span
                    className={`credential-provider-badge credential-provider-badge--${credentialProviderTone(
                      credential
                    )}`}
                  >
                    <CredentialProviderIcon credential={credential} />
                    <span>{credentialProviderLabel(credential)}</span>
                  </span>
                  <div className="credential-identity">
                    <strong className="config-strong" title={credential.alias}>
                      {credential.alias}
                    </strong>
                    <span className="config-subline">
                      {credentialStorageLabel(credential)}
                    </span>
                  </div>
                  <div className="credential-status">
                    <span className="credential-version-badge tabular-nums">V{credential.version}</span>
                    <StatusBadge tone={credentialTone(credential.status)}>
                      {credentialStatusLabel(credential)}
                    </StatusBadge>
                    {credential.failureCode ? (
                      <span className="config-subline config-subline--warn">
                        {credentialFailureText(credential.failureCode)}
                      </span>
                    ) : null}
                  </div>
                  <span className="credential-ref-count">
                    {configsError || resourcesError ? (
                      <span className="config-muted">引用未核验</span>
                    ) : referenceCount === 0 ? (
                      <span className="config-muted">未被引用</span>
                    ) : (
                      <span title={`${usage.used.length} 个智能体环境 · ${mcpRefs} 个 MCP 服务`}>
                        {referenceCount} 处引用
                      </span>
                    )}
                  </span>
                  <time className="credential-updated" dateTime={credential.updatedAt}>
                    {new Date(credential.updatedAt).toLocaleDateString()}
                  </time>
                  <div className="credential-actions">
                    <button
                      type="button"
                      className="quiet-button"
                      aria-label={`复制凭据 ID ${credential.alias}`}
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(credential.credentialId)
                          .then(() => setActionNotice(`已复制凭据「${credential.alias}」的 ID。`))
                          .catch(() => setActionError('复制凭据 ID 失败。'));
                      }}
                    >
                      <Clipboard size={13} aria-hidden="true" />
                      复制 ID
                    </button>
                    {credential.status !== 'revoked' ? (
                      <>
                        <button
                          type="button"
                          className="quiet-button"
                          aria-label={`轮换 ${credential.alias}`}
                          data-credential-action="rotate"
                          data-credential-id={credential.credentialId}
                          onClick={() => setDialog({ kind: 'rotate', credential })}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          轮换密钥
                        </button>
                        <button
                          type="button"
                          className="quiet-button"
                          aria-label={`吊销 ${credential.alias}`}
                          data-credential-action="revoke"
                          data-credential-id={credential.credentialId}
                          onClick={() => setDialog({ kind: 'revoke', credential })}
                        >
                          <ShieldOff size={13} aria-hidden="true" />
                          吊销
                        </button>
                      </>
                    ) : (
                      <span className="config-muted">已吊销</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <p className="config-footnote">
          <KeyRound size={13} aria-hidden="true" />
          密钥只存在于当前新建/轮换提交的生命周期；成功、失败或关闭后清空，不进入会话存储、草稿缓存或列表。
        </p>
        </>
      )}

      {view === 'credentials' && dialog?.kind === 'create' ? (
        <CreateCredentialDialog
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          onClose={() => setDialog(null)}
          onRefresh={onRetry}
          fallbackFocus={() => credentialActionTarget('create', '')}
          onCreated={() => {
            setDialog(null);
            onChanged();
          }}
          onError={(message) => setActionError(message)}
        />
      ) : view === 'credentials' && dialog?.kind === 'rotate' ? (
        <RotateCredentialDialog
          credential={dialog.credential}
          onClose={() => setDialog(null)}
          onRefresh={onRetry}
          fallbackFocus={() => credentialActionTarget('rotate', dialog.credential.credentialId)}
          onDone={(updated) => {
            setDialog(null);
            setActionNotice(
              `密钥「${updated.alias}」已成功轮换至 V${updated.version}。`
            );
            onChanged();
          }}
        />
      ) : view === 'credentials' && dialog?.kind === 'revoke' ? (
        <RevokeCredentialDialog
          credential={dialog.credential}
          onClose={() => setDialog(null)}
          onRefresh={onRetry}
          fallbackFocus={() => credentialActionTarget('revoke', dialog.credential.credentialId)}
          onDone={() => {
            setDialog(null);
            onChanged();
          }}
        />
      ) : null}
    </section>
  );
}

function SecretField({
  value,
  onChange,
  label = 'Secret'
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly label?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="new-password"
        spellCheck={false}
      />
      <small>只提交给本机凭据存储；成功后从表单清空，失败/关闭也清空。</small>
    </label>
  );
}

function credentialActionTarget(action: string, credentialId: string): HTMLElement | null {
  const selector = credentialId === ''
    ? `[data-credential-action="${action}"]`
    : `[data-credential-action="${action}"][data-credential-id="${credentialId}"]`;
  return (
    document.querySelector<HTMLElement>(selector) ??
    document.querySelector<HTMLElement>('.config-page__header h1')
  );
}

function CreateCredentialDialog({
  runtimes,
  runtimePreferences,
  onClose,
  onRefresh,
  onCreated,
  onError,
  fallbackFocus
}: {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onCreated: () => void;
  readonly onError: (message: string) => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const [alias, setAlias] = useState('');
  const [secret, setSecret] = useState('');
  const [usage, setUsage] = useState<CredentialUsage>('model-provider');
  const [providerId, setProviderId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedRef, setFailedRef] = useState<CredentialFailureRef | null>(null);
  const [failed, setFailed] = useState(false);

  const compatibleBrands = useMemo(
    () =>
      usage === 'model-provider' && providerId !== ''
        ? compatibleRuntimeBrandsForProvider(providerId, runtimes, runtimePreferences)
        : [],
    [providerId, runtimePreferences, runtimes, usage]
  );

  const close = () => {
    setSecret('');
    onClose();
  };

  const submit = async () => {
    if (busy || failed) return;
    setBusy(true);
    setError(null);
    try {
      await chatApi.createCredential({
        alias: alias.trim(),
        secret,
        usage,
        ...(usage === 'model-provider' && providerId !== '' ? { providerId } : {})
      });
      setSecret('');
      onCreated();
    } catch (createError) {
      setSecret('');
      setFailed(true);
      onRefresh();
      const ref = credentialFailureRef(createError);
      setFailedRef(ref);
      const message = createError instanceof Error ? createError.message : String(createError);
      setError(
        ref === null
          ? `${message}（Secret 已清空；alias 保留。结果没有可核对的响应引用，请关闭后核对列表，不会自动新建替代引用。）`
          : `${message}（Secret 已清空；alias 保留。凭据引用 ${ref.credentialId} 已创建，请核对后再沿原引用轮换或撤销，不要重新新建。）`
      );
      onError(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="新建 API 密钥"
      description="手工录入。不会读取 Native 账号、现有 auth 文件或全局环境变量。"
      onClose={close}
      busy={busy}
      fallbackFocus={fallbackFocus}
      footer={
        failed ? (
          <button type="button" className="primary-button" onClick={close} disabled={busy}>
            关闭并去列表核对
          </button>
        ) : (
          <>
            <button type="button" className="quiet-button" onClick={close} disabled={busy}>取消</button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void submit()}
              disabled={busy || alias.trim() === '' || secret === ''}
            >
              {busy ? '正在写入…' : '保存密钥'}
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <label className="field">
          <span>密钥别名</span>
          <input
            value={alias}
            onChange={(event) => setAlias(event.target.value)}
            maxLength={200}
            disabled={failed || busy}
            autoFocus
          />
          <small>只用于本机识别，不能包含 Secret。</small>
        </label>
        <div className="field">
          <span>用途</span>
          <StudioSelect<CredentialUsage>
            ariaLabel="凭据用途"
            value={usage}
            disabled={failed || busy}
            options={[
              {
                value: 'model-provider',
                label: '模型提供方',
                description: '供智能体选择模型时匹配的 API Key'
              },
              {
                value: 'mcp',
                label: 'MCP',
                description: '仅用于 MCP 服务的受控密钥引用'
              }
            ]}
            onChange={(nextUsage) => {
              setUsage(nextUsage);
              if (nextUsage === 'mcp') setProviderId('');
            }}
          />
          <small>用途创建后固定；轮换/撤销不会改变用途。</small>
        </div>
        {usage === 'model-provider' ? (
          <div className="field">
            <span>适用模型供应商</span>
            <StudioSelect
              ariaLabel="适用模型供应商"
              placeholder="通用 / 不限（留空）"
              value={providerId}
              disabled={failed || busy}
              searchable
              options={[
                { value: '', label: '通用 / 不限（留空）' },
                ...STANDARD_CREDENTIAL_PROVIDERS.map((provider) => ({
                  value: provider.id,
                  label: provider.label,
                  badge: provider.id
                }))
              ]}
              onChange={(nextProviderId) => setProviderId(nextProviderId)}
            />
            <small>
              {providerId === ''
                ? '留空时作为通用密钥，所有模型供应商下均可见；指定后在新建智能体时按所选供应商自动过滤。'
                : compatibleBrands.length > 0
                  ? `本机已安装且兼容该供应商的 CLI：${compatibleBrands.map((b) => b.displayName).join('、')}。`
                  : '选定供应商后，将在新建与配置智能体时按该供应商自动匹配。'}
            </small>
          </div>
        ) : null}
        {failedRef ? (
          <dl className="config-facts config-facts--inline">
            <div><dt>已创建引用</dt><dd className="config-mono">{failedRef.credentialId}</dd></div>
            <div><dt>版本</dt><dd>V{failedRef.version}</dd></div>
            <div><dt>失败</dt><dd>{credentialFailureText(failedRef.failureCode)}</dd></div>
          </dl>
        ) : null}
        <SecretField value={secret} onChange={setSecret} />
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}

function RotateCredentialDialog({
  credential,
  onClose,
  onRefresh,
  onDone,
  fallbackFocus
}: {
  readonly credential: CredentialSummary;
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onDone: (updated: CredentialSummary) => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [failed, setFailed] = useState(false);

  const close = () => {
    setSecret('');
    onClose();
  };

  const submit = async () => {
    if (busy || failed) return;
    setBusy(true);
    setError(null);
    setUnknown(false);
    try {
      const updated = await chatApi.rotateCredential(
        credential.credentialId,
        credential.version,
        secret
      );
      setSecret('');
      onDone(updated);
    } catch (rotateError) {
      setSecret('');
      setFailed(true);
      onRefresh();
      const ref = credentialFailureRef(rotateError, credential.credentialId);
      if (ref === null) {
        setUnknown(true);
        setError(
          `${rotateError instanceof Error ? rotateError.message : String(rotateError)} 写入结果未知：没有可核对的响应引用，Secret 已清空。请刷新列表核对，不会自动重试或改投其他引用。`
        );
      } else {
        setError(
          `${rotateError instanceof Error ? rotateError.message : String(rotateError)} 原引用 ${ref.credentialId} 已核对（提交 V${credential.version}，当前 V${ref.version}）；Secret 已清空，请回到列表核对后再操作。`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="轮换密钥"
      description="只替换这个密钥引用的 Secret，不改变别名、来源或已有智能体关联。"
      onClose={close}
      busy={busy}
      fallbackFocus={fallbackFocus}
      footer={
        failed ? (
          <button type="button" className="primary-button" onClick={close} disabled={busy}>
            关闭并去列表核对
          </button>
        ) : (
          <>
            <button type="button" className="quiet-button" onClick={close} disabled={busy}>
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void submit()}
              disabled={busy || secret === ''}
            >
              {busy ? '正在写入…' : `轮换到 V${credential.version + 1}`}
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <dl className="config-facts config-facts--inline">
          <div><dt>Alias</dt><dd>{credential.alias}</dd></div>
          <div><dt>凭据 ID</dt><dd className="config-mono">{credential.credentialId}</dd></div>
          <div><dt>期望版本</dt><dd>V{credential.version}</dd></div>
        </dl>
        <SecretField value={secret} onChange={setSecret} label="新 Secret" />
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}

function RevokeCredentialDialog({
  credential,
  onClose,
  onRefresh,
  onDone,
  fallbackFocus
}: {
  readonly credential: CredentialSummary;
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onDone: () => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const submit = async () => {
    if (busy || failed) return;
    setBusy(true);
    setError(null);
    try {
      await chatApi.revokeCredential(credential.credentialId, credential.version);
      onDone();
    } catch (revokeError) {
      setFailed(true);
      onRefresh();
      const ref = credentialFailureRef(revokeError, credential.credentialId);
      setError(
        ref === null
          ? `${revokeError instanceof Error ? revokeError.message : String(revokeError)} 撤销结果未知；请刷新列表核对，不会自动重试。`
          : `${revokeError instanceof Error ? revokeError.message : String(revokeError)} 原引用 ${ref.credentialId} 已核对（提交 V${credential.version}，当前 V${ref.version}）；请回到列表核对后再操作。`
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="吊销密钥"
      description="吊销会从本机密钥存储移除该密钥内容；已关联智能体或 MCP 服务中的引用不会自动替换。"
      onClose={onClose}
      busy={busy}
      fallbackFocus={fallbackFocus}
      footer={
        failed ? (
          <button type="button" className="primary-button" onClick={onClose} disabled={busy}>
            关闭并去列表核对
          </button>
        ) : (
          <>
            <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="button" className="primary-button" onClick={() => void submit()} disabled={busy}>
              {busy ? '正在吊销…' : `吊销 ${credential.alias}`}
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <p>
          确定吊销密钥「{credential.alias}」？吊销后引用该密钥的服务将无法继续使用，此操作不可撤销。
        </p>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}
