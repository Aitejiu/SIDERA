import { useMemo, useState } from 'react';
import { Plus, RefreshCw, Search, Terminal, Wrench } from 'lucide-react';

import type {
  RuntimeConfigSummary,
  RuntimeDiscoveryCandidate,
  RuntimeDiscoveryResult,
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { RuntimeInstallGuide } from './RuntimeInstallGuide.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  SettingsCard,
  StatusBadge
} from '../config/layout.js';

export function runtimeTitle(runtime: RuntimeInstallation): string {
  const name = runtime.executablePath.split('/').filter(Boolean).at(-1) ?? runtime.kind;
  return `${name} · ${runtime.version || '版本未确认'}`;
}

export function capabilityCounts(runtime: RuntimeInstallation) {
  const values = Object.values(runtime.capabilities);
  return {
    supported: values.filter((item) => item.status === 'supported').length,
    unsupported: values.filter((item) => item.status === 'unsupported').length,
    unconfirmed: values.filter((item) => item.status === 'unconfirmed').length
  };
}

interface RuntimesPageProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly discovery: RuntimeDiscoveryResult | null;
  readonly discoveryLoading: boolean;
  readonly discoveryError: string | null;
  readonly onRetry: () => void;
  readonly onRefreshDiscovery: () => void;
  readonly onOpenRuntime: (runtimeId: string) => void;
  readonly onChanged: () => void;
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  opencode: 'OpenCode',
  codex: 'Codex CLI',
  claude: 'Claude Code',
  pi: 'Pi'
};

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  path: 'PATH',
  known_location: '常见安装位置',
  mac_app_bundle: 'macOS 应用包',
  login_shell: '登录 Shell'
};

function discoveryLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

function discoverySourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

function discoveryReason(code: string): string {
  if (code === 'login_shell_unavailable') {
    return '登录 Shell 路径补全失败，部分仅存在于交互式 Shell 的安装可能未显示。';
  }
  return '部分安装未能完成发现。';
}

export function RuntimesPage({
  runtimes,
  configs,
  loading,
  error,
  discovery,
  discoveryLoading,
  discoveryError,
  onRetry,
  onRefreshDiscovery,
  onOpenRuntime,
  onChanged
}: RuntimesPageProps) {
  const [search, setSearch] = useState('');
  const [registerDraft, setRegisterDraft] = useState<{
    readonly executablePath: string;
    readonly kind: string;
  } | null>(null);
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? runtimes
        : runtimes.filter((runtime) =>
            [runtime.executablePath, runtime.kind, runtime.version].some((value) =>
              value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, runtimes]
  );

  return (
    <section className="config-page" aria-labelledby="runtimes-title">
      <PageHeader
        title="运行时"
        count={runtimes.length}
        description="发现本机已安装的 OpenCode、Codex CLI、Claude Code 与 Pi；发现只检查文件，不执行版本、不读取登录、不启动 Native。"
        actions={
          <>
            <button
              type="button"
              className="quiet-button"
              onClick={() => {
                onRetry();
                onRefreshDiscovery();
              }}
              disabled={loading || discoveryLoading}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => setRegisterDraft({ executablePath: '', kind: '' })}
            >
              <Plus size={14} aria-hidden="true" />
              手动登记
            </button>
          </>
        }
      />
      <div className="config-toolbar">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索运行时"
            placeholder="搜索路径、kind 或版本…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        {query !== '' ? (
          <span className="config-result-count" role="status">
            匹配 {visible.length} / {runtimes.length}
          </span>
        ) : null}
      </div>

      {runtimes.length === 0 &&
      !discoveryLoading &&
      discoveryError === null &&
      discovery?.status === 'complete' &&
      discovery.candidates.length === 0 ? (
        <RuntimeInstallGuide />
      ) : null}
      <SettingsCard
        title="发现的本机运行时"
        description="这里只回答“本机装了什么”。适配器可用性与是否已登记是两件独立事实；发现不会执行版本探测。"
        actions={
          <button
            type="button"
            className="quiet-button"
            onClick={onRefreshDiscovery}
            disabled={discoveryLoading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            刷新发现
          </button>
        }
      >
        {discoveryLoading ? (
          <LoadingState label="正在发现本机运行时…" />
        ) : discoveryError ? (
          <ErrorNotice
            message={discoveryError}
            onRetry={onRefreshDiscovery}
            retryLabel="重新发现"
          />
        ) : discovery === null ? (
          <LoadingState label="等待首次发现…" />
        ) : discovery.status === 'error' && discovery.candidates.length === 0 ? (
          <ErrorNotice
            message={discoveryReason(discovery.reasonCode ?? '')}
            onRetry={onRefreshDiscovery}
            retryLabel="重新发现"
          />
        ) : (
          <>
            {discovery.status !== 'complete' ? (
              <p className="config-notice" role="status">
                {discoveryReason(discovery.reasonCode ?? '')}
              </p>
            ) : null}
            {discovery.candidates.length === 0 ? (
              <EmptyState
                title="未发现本机运行时"
                description="已检查 PATH 和常见安装位置；也可以手动指定可执行文件绝对路径。"
                action={
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => setRegisterDraft({ executablePath: '', kind: '' })}
                  >
                    <Plus size={14} aria-hidden="true" />
                    手动指定路径
                  </button>
                }
              />
            ) : (
              <div className="config-table-wrap">
                <table className="config-table">
                  <thead>
                    <tr>
                      <th scope="col">安装</th>
                      <th scope="col">路径</th>
                      <th scope="col">来源</th>
                      <th scope="col">版本</th>
                      <th scope="col">适配器</th>
                      <th scope="col"><span className="sr-only">操作</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {discovery.candidates.map((candidate) => {
                      const adapterAvailable = candidate.adapter.status === 'available';
                      return (
                        <tr key={`${candidate.kind}:${candidate.executablePath}`}>
                          <td>
                            <div className="config-identity">
                              <span className="config-avatar config-avatar--square" aria-hidden="true">
                                <Terminal size={15} />
                              </span>
                              <div>
                                <strong>{discoveryLabel(candidate.kind)}</strong>
                                <span className="config-subline">{candidate.kind}</span>
                              </div>
                            </div>
                          </td>
                          <td>
                            <span className="config-mono config-truncate" title={candidate.executablePath}>
                              {candidate.executablePath}
                            </span>
                          </td>
                          <td>{discoverySourceLabel(candidate.source)}</td>
                          <td>
                            {candidate.version ?? <span className="config-muted">未探测</span>}
                          </td>
                          <td>
                            <StatusBadge tone={adapterAvailable ? 'complete' : 'blocked'}>
                              {adapterAvailable ? '可登记' : '暂不支持执行'}
                            </StatusBadge>
                          </td>
                          <td className="config-row-actions">
                            {candidate.linkedRuntimeId !== undefined ? (
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() => onOpenRuntime(candidate.linkedRuntimeId!)}
                              >
                                已登记 · 打开
                              </button>
                            ) : adapterAvailable ? (
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() =>
                                  setRegisterDraft({
                                    executablePath: candidate.executablePath,
                                    kind: candidate.kind
                                  })
                                }
                              >
                                登记此安装
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="quiet-button"
                                disabled
                                title="该 Runtime 只被发现，尚未接入执行适配器。"
                              >
                                暂不支持执行
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </SettingsCard>

      {loading ? (
        <LoadingState label="正在读取已登记运行时…" />
      ) : error ? (
        <ErrorNotice message={error} onRetry={onRetry} />
      ) : visible.length === 0 ? (
        query !== '' ? (
          <EmptyState
            title="没有匹配的运行时"
            description={`没有运行时匹配 “${search.trim()}”。`}
            action={
              <button type="button" className="quiet-button" onClick={() => setSearch('')}>
                清除搜索
              </button>
            }
          />
        ) : (
          <EmptyState
            title="还没有登记运行时"
            description="登记会显式执行一次版本探测，但不会连接模型或创建 Session。"
            action={
              <button
                type="button"
                className="primary-button"
                onClick={() => setRegisterDraft({ executablePath: '', kind: '' })}
              >
                <Plus size={14} aria-hidden="true" />
                手动登记
              </button>
            }
          />
        )
      ) : (
        <div className="config-table-wrap">
          <table className="config-table">
            <thead>
              <tr>
                <th scope="col">安装</th>
                <th scope="col">路径</th>
                <th scope="col">能力</th>
                <th scope="col">关联运行配置</th>
                <th scope="col">健康</th>
                <th scope="col">实际负载</th>
                <th scope="col">费用</th>
                <th scope="col">登记时间</th>
                <th scope="col"><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((runtime) => {
                const counts = capabilityCounts(runtime);
                const linked = configs.filter((config) => config.runtimeId === runtime.runtimeId);
                return (
                  <tr key={runtime.runtimeId}>
                    <td>
                      <div className="config-identity">
                        <span className="config-avatar config-avatar--square" aria-hidden="true">
                          <Terminal size={15} />
                        </span>
                        <div>
                          <button
                            type="button"
                            className="config-link"
                            title={runtimeTitle(runtime)}
                            onClick={() => onOpenRuntime(runtime.runtimeId)}
                          >
                            {runtimeTitle(runtime)}
                          </button>
                          <span className="config-subline">{runtime.kind}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className="config-mono config-truncate" title={runtime.executablePath}>
                        {runtime.executablePath}
                      </span>
                    </td>
                    <td>
                      <span className="config-badge-row">
                        <StatusBadge tone={counts.unsupported > 0 ? 'attention' : 'complete'}>
                          支持 {counts.supported}
                        </StatusBadge>
                        {counts.unconfirmed > 0 ? <StatusBadge>未核验 {counts.unconfirmed}</StatusBadge> : null}
                        {counts.unsupported > 0 ? <StatusBadge tone="blocked">不支持 {counts.unsupported}</StatusBadge> : null}
                      </span>
                    </td>
                    <td>{linked.length === 0 ? '未关联' : `${linked.length} 个`}</td>
                    <td className="config-nowrap"><span className="config-muted">未提供</span></td>
                    <td className="config-nowrap"><span className="config-muted">未提供</span></td>
                    <td className="config-nowrap"><span className="config-muted">未提供</span></td>
                    <td><time dateTime={runtime.registeredAt}>{new Date(runtime.registeredAt).toLocaleString()}</time></td>
                    <td className="config-row-actions">
                      <button type="button" className="quiet-button" onClick={() => onOpenRuntime(runtime.runtimeId)}>
                        打开
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="config-footnote">
        <Wrench size={13} aria-hidden="true" />
        健康、实际负载、费用和容量没有可核验来源，页面保留缺值位置，不推测动态指标。
      </p>

      {registerDraft !== null ? (
        <RegisterRuntimeDialog
          initialPath={registerDraft.executablePath}
          initialKind={registerDraft.kind}
          onClose={() => setRegisterDraft(null)}
          onRegistered={(runtime) => {
            setRegisterDraft(null);
            onChanged();
            onOpenRuntime(runtime.runtimeId);
          }}
        />
      ) : null}
    </section>
  );
}

function RegisterRuntimeDialog({
  initialPath,
  initialKind,
  onClose,
  onRegistered
}: {
  readonly initialPath?: string;
  readonly initialKind?: string;
  readonly onClose: () => void;
  readonly onRegistered: (runtime: RuntimeInstallation) => void;
}) {
  const [executablePath, setExecutablePath] = useState(initialPath ?? '');
  const [kind, setKind] = useState(initialKind ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const runtime = await chatApi.registerRuntime(
        executablePath.trim(),
        kind.trim() === '' ? undefined : kind.trim()
      );
      onRegistered(runtime);
    } catch (registerError) {
      setError(registerError instanceof Error ? registerError.message : String(registerError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="登记本机运行时"
      description="这是一个显式版本探测动作，不是连接模型或启动推理。路径必须是本机绝对路径。"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>取消</button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void submit()}
            disabled={busy || executablePath.trim() === '' || !executablePath.trim().startsWith('/')}
          >
            {busy ? '正在探测…' : '登记并探测版本'}
          </button>
        </>
      }
    >
      <div className="config-form">
        <label className="field">
          <span>可执行文件绝对路径</span>
          <input
            value={executablePath}
            onChange={(event) => setExecutablePath(event.target.value)}
            placeholder="/usr/local/bin/opencode 或 /usr/local/bin/codex"
            spellCheck={false}
            autoFocus
          />
          <small>登记只保存路径、版本和公开 capabilities；不会保存或读取任何凭据。</small>
        </label>
        <label className="field">
          <span>Runtime kind（可选）</span>
          <input
            value={kind}
            onChange={(event) => setKind(event.target.value)}
            placeholder="留空使用服务端默认 kind"
            spellCheck={false}
          />
          <small>首版只登记已接入的 adapter；不会连接模型或读取凭据。</small>
        </label>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}
