import { useEffect, useMemo, useState } from 'react';
import {
  KeyRound,
  LockKeyhole,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldOff,
  Search
} from 'lucide-react';

import type {
  CredentialSummary,
  CredentialUsage,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { sourceLabel, statusLabel } from '../config/format.js';
import { MemoryConnectionsPanel } from './MemoryConnectionsPanel.js';
import {
  STANDARD_CREDENTIAL_PROVIDERS,
  compatibleRuntimeBrandsForProvider,
  groupRuntimesByKind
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
  readonly onOpenRuntimes?: () => void;
  readonly roles?: readonly RoleSummary[];
  readonly rolesLoading?: boolean;
  readonly rolesError?: string | null;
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

function credentialUsageLabel(usage: CredentialUsage | undefined): string {
  if (usage === 'mcp') return 'MCP';
  return usage === 'model-provider' ? '模型提供方' : '模型提供方（旧记录）';
}

function connectionView(): 'credentials' | 'memory' {
  return new URLSearchParams(window.location.search).get('view') === 'memory' ? 'memory' : 'credentials';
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
  onOpenRuntimes,
  roles,
  rolesLoading = false,
  rolesError = null
}: ConnectionsPageProps) {
  const [view, setView] = useState<'credentials' | 'memory'>(connectionView);
  const [scope, setScope] = useState<'current' | 'revoked'>('current');
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const sync = () => setView(connectionView());
    window.addEventListener('popstate', sync);
    window.addEventListener('workbench:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('workbench:navigate', sync);
    };
  }, []);

  const selectView = (next: 'credentials' | 'memory') => {
    setView(next);
    const target = next === 'memory' ? '/connections?view=memory' : '/connections';
    if (`${window.location.pathname}${window.location.search}` !== target) {
      window.history.pushState({}, '', target);
    }
  };

  const installedBrands = useMemo(
    () => groupRuntimesByKind(runtimes, runtimePreferences),
    [runtimePreferences, runtimes]
  );
  const current = useMemo(() => credentials.filter((item) => item.status !== 'revoked'), [credentials]);
  const revoked = useMemo(() => credentials.filter((item) => item.status === 'revoked'), [credentials]);
  const scoped = scope === 'revoked' ? revoked : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((credential) =>
            [credential.alias, credential.source, credential.status, credential.providerId ?? ''].some(
              (value) => value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, scoped]
  );
  const activeCount = credentials.filter((item) => item.status === 'active').length;
  const failedCount = credentials.filter((item) => item.status === 'failed').length;

  return (
    <section className="config-page connections-sheet-wrap" aria-labelledby="connections-title">
      <PageHeader
        title="连接与凭据"
        {...(view === 'credentials' ? { count: credentials.length } : {})}
        description={view === 'memory'
          ? '托管记忆连接与角色绑定入口；此页只读取/创建/归档连接，不启动引擎或读取正文。'
          : '本机 API 密钥引用与运行配置的使用关系。页面不会显示 Secret、可恢复 Key 片段或假 Native 账号。'}
        actions={view === 'credentials' ? (
          <>
            <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
            <button
              type="button"
              className="primary-button"
              data-credential-action="create"
              onClick={() => setDialog({ kind: 'create' })}
            >
              <Plus size={14} aria-hidden="true" />
              新建凭据
            </button>
          </>
        ) : undefined}
      />

      <div className="segmented connections-view-tabs" role="group" aria-label="连接类型">
        <button
          type="button"
          aria-pressed={view === 'credentials'}
          data-connections-view="credentials"
          onClick={() => selectView('credentials')}
        >
          API 密钥
        </button>
        <button
          type="button"
          aria-pressed={view === 'memory'}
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
          onChanged={onMemoryChanged}
        />
      ) : (
        <>
        <section className="native-import-note connections-auth-banner" aria-label="认证方式协同说明">
          <div>
            <h2>本机 CLI 登录 vs 工作台 API 密钥</h2>
            <p>
              {installedBrands.length > 0
                ? `当前已同步 ${installedBrands.length} 个本机 CLI 品牌（${installedBrands
                    .slice(0, 4)
                    .map((brand) => brand.displayName)
                    .join('、')}${installedBrands.length > 4 ? ' 等' : ''}），智能体默认可直接沿用 CLI 本机登录，无需重复录入 API Key。仅当需要为指定模型供应商注入独立密钥或配置 MCP 凭据时，才需在此处管理。`
                : '本机 CLI 运行时（如 OpenCode / Codex / Claude Code）默认可直接沿用各自的本机原生登录；仅当需要为特定模型供应商注入自定义 API Key 或配置 MCP 密钥时，才需在此处录入工作台凭据。'}
            </p>
          </div>
          <div className="connections-auth-banner__actions">
            <StatusBadge tone={installedBrands.length > 0 ? 'complete' : 'neutral'}>
              本机 CLI {installedBrands.length} 个已就绪
            </StatusBadge>
            {onOpenRuntimes ? (
              <button type="button" className="quiet-button" onClick={onOpenRuntimes}>
                前往运行时
              </button>
            ) : null}
          </div>
        </section>

        <div className="connection-summary">
          <span><KeyRound size={14} aria-hidden="true" />可用 {activeCount}</span>
          <span>待处理/失败 {current.length - activeCount}</span>
          <span>已撤销 {revoked.length}</span>
          <span>失败记录 {failedCount}</span>
        </div>

        <div className="config-toolbar">
          <label className="config-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索连接"
              placeholder="搜索 alias、来源或状态…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <div className="segmented" role="group" aria-label="凭据范围">
            <button type="button" aria-pressed={scope === 'current'} onClick={() => setScope('current')}>
              当前 <span>{current.length}</span>
            </button>
            <button type="button" aria-pressed={scope === 'revoked'} onClick={() => setScope('revoked')}>
              已撤销 <span>{revoked.length}</span>
            </button>
          </div>
        </div>

        {actionError ? <ErrorNotice message={actionError} /> : null}
        {loading ? (
          <LoadingState label="正在读取凭据 metadata…" />
        ) : error ? (
          <ErrorNotice message={error} onRetry={onRetry} />
        ) : visible.length === 0 ? (
          query !== '' ? (
            <EmptyState
              title="没有匹配的连接"
              description={`没有凭据匹配 “${search.trim()}”。`}
              action={
                <button type="button" className="quiet-button" onClick={() => setSearch('')}>清除搜索</button>
              }
            />
          ) : scope === 'revoked' ? (
            <EmptyState title="还没有已撤销凭据" description="撤销后的凭据引用会出现在这里。" />
          ) : (
            <EmptyState
              title="还没有凭据"
              description="手工录入一个本机凭据；这不会读取 Native 账号，也不会调用模型。"
              action={
                <button type="button" className="primary-button" onClick={() => setDialog({ kind: 'create' })}>
                  <Plus size={14} aria-hidden="true" />
                  新建凭据
                </button>
              }
            />
          )
        ) : (
          <div className="config-table-wrap">
            <table className="config-table">
              <thead>
                <tr>
                  <th scope="col">Alias</th>
                  <th scope="col">来源</th>
                  <th scope="col">用途</th>
                  <th scope="col">适用供应商 (Provider)</th>
                  <th scope="col">状态</th>
                  <th scope="col">版本</th>
                  <th scope="col">使用关系</th>
                  <th scope="col">最近更新</th>
                  <th scope="col"><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {visible.map((credential) => {
                  const usage = usageLabel(credential, configs);
                  const isMcp = credential.usage === 'mcp';
                  const compatibleBrands =
                    !isMcp && credential.providerId
                      ? compatibleRuntimeBrandsForProvider(
                          credential.providerId,
                          runtimes,
                          runtimePreferences
                        )
                      : [];
                  return (
                    <tr key={credential.credentialId}>
                      <td>
                        <div className="config-identity">
                          <span className="config-avatar config-avatar--square" aria-hidden="true">
                            <LockKeyhole size={15} />
                          </span>
                          <div>
                            <strong className="config-strong" title={credential.alias}>{credential.alias}</strong>
                            <span className="config-subline">本机凭据引用</span>
                          </div>
                        </div>
                      </td>
                      <td>{sourceLabel(credential.source)}</td>
                      <td>{credentialUsageLabel(credential.usage)}</td>
                      <td>
                        {isMcp ? (
                          <span className="config-muted">—</span>
                        ) : credential.providerId ? (
                          <div>
                            <StatusBadge tone="neutral">{credential.providerId}</StatusBadge>
                            {compatibleBrands.length > 0 ? (
                              <span className="config-subline">
                                兼容：{compatibleBrands.map((b) => b.displayName).join('、')}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <StatusBadge tone="neutral">通用（未限定）</StatusBadge>
                        )}
                      </td>
                      <td>
                        <StatusBadge tone={credentialTone(credential.status)}>
                          {statusLabel(credential.status)}
                        </StatusBadge>
                        {credential.failureCode ? (
                          <span className="config-subline config-subline--warn">
                            {credentialFailureText(credential.failureCode)}
                          </span>
                        ) : null}
                      </td>
                      <td>V{credential.version}</td>
                      <td>
                        {configsError ? (
                          <span className="config-muted">使用关系未核验</span>
                        ) : usage.used.length === 0 ? (
                          <span className="config-muted">未被运行配置引用</span>
                        ) : (
                          <span title={usage.used.map((config) => config.name).join('、')}>
                            {usage.used.length} 个运行配置
                          </span>
                        )}
                      </td>
                      <td><time dateTime={credential.updatedAt}>{new Date(credential.updatedAt).toLocaleString()}</time></td>
                      <td className="config-row-actions">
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
                              轮换
                            </button>
                            <button
                              type="button"
                              className="icon-button"
                              title="撤销凭据"
                              aria-label={`撤销 ${credential.alias}`}
                              data-credential-action="revoke"
                              data-credential-id={credential.credentialId}
                              onClick={() => setDialog({ kind: 'revoke', credential })}
                            >
                              <ShieldOff size={14} aria-hidden="true" />
                            </button>
                          </>
                        ) : (
                          <span className="config-muted">已撤销</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <section className="native-import-note" aria-labelledby="native-import-title">
          <div>
            <h2 id="native-import-title">Native 账号导入</h2>
            <p>
              当前 Runtime 2.2.7 只提供 integration 级的 standalone list/export，无法只读取选中的
              Native 账号，也不能把整个 integration 秘密当作单个凭据。因此这里不提供导入按钮，
              也不会列出虚构的 Native 账号；请使用“新建凭据”手工录入。
            </p>
          </div>
          <StatusBadge tone="attention">当前版本不支持选中账号导入</StatusBadge>
        </section>

        <p className="config-footnote">
          <KeyRound size={13} aria-hidden="true" />
          Secret 只存在于当前新建/轮换提交的生命周期；成功、失败或关闭后清空，不进入会话存储、草稿缓存或列表。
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
          onDone={() => {
            setDialog(null);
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
      title="新建本机凭据"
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
              {busy ? '正在写入…' : '保存凭据'}
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <label className="field">
          <span>Alias</span>
          <input
            value={alias}
            onChange={(event) => setAlias(event.target.value)}
            maxLength={200}
            disabled={failed || busy}
            autoFocus
          />
          <small>只用于本机识别，不能包含 Secret。</small>
        </label>
        <label className="field">
          <span>用途</span>
          <select
            value={usage}
            onChange={(event) => {
              const nextUsage = event.target.value as CredentialUsage;
              setUsage(nextUsage);
              if (nextUsage === 'mcp') setProviderId('');
            }}
            disabled={failed || busy}
            aria-label="凭据用途"
          >
            <option value="model-provider">模型提供方</option>
            <option value="mcp">MCP</option>
          </select>
          <small>用途创建后固定；轮换/撤销不会改变用途。</small>
        </label>
        {usage === 'model-provider' ? (
          <label className="field">
            <span>适用模型供应商（Provider）</span>
            <select
              value={providerId}
              onChange={(event) => setProviderId(event.target.value)}
              disabled={failed || busy}
              aria-label="适用模型供应商"
            >
              <option value="">通用 / 不限（留空）</option>
              {STANDARD_CREDENTIAL_PROVIDERS.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.label}
                </option>
              ))}
            </select>
            <small>
              {providerId === ''
                ? '留空时作为通用密钥，所有模型供应商下均可见；指定后在新建智能体时按所选供应商自动过滤。'
                : compatibleBrands.length > 0
                  ? `本机已安装且兼容该供应商的 CLI：${compatibleBrands.map((b) => b.displayName).join('、')}。`
                  : '选定供应商后，将在新建智能体与角色配置中按该供应商自动匹配。'}
            </small>
          </label>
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
  readonly onDone: () => void;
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
      await chatApi.rotateCredential(credential.credentialId, credential.version, secret);
      setSecret('');
      onDone();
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
      title="轮换凭据 Secret"
      description="只替换这个凭据引用的 Secret，不改变 alias、来源或运行配置引用。"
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
      title="撤销凭据"
      description="撤销会从本机凭据存储删除该引用的 Secret；角色/运行配置中的引用不会被自动替换。"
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
              {busy ? '正在撤销…' : `撤销 ${credential.alias}`}
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <p>
          将撤销 <strong>{credential.alias}</strong>（{credential.credentialId}，V{credential.version}）。
          使用它的运行配置会变为待补配置，不会自动切换到其他 Key。
        </p>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}
