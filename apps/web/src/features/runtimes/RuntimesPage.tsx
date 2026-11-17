import { useMemo, useState } from 'react';
import { Plus, RefreshCw, Search, Terminal, Wrench } from 'lucide-react';

import type { RuntimeConfigSummary, RuntimeInstallation } from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge,
  type StatusTone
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
  readonly onRetry: () => void;
  readonly onOpenRuntime: (runtimeId: string) => void;
  readonly onChanged: () => void;
}

export function RuntimesPage({
  runtimes,
  configs,
  loading,
  error,
  onRetry,
  onOpenRuntime,
  onChanged
}: RuntimesPageProps) {
  const [search, setSearch] = useState('');
  const [registerOpen, setRegisterOpen] = useState(false);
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
        description="已登记的本机 Runtime 安装。读取页面或刷新只 GET，不探测版本、不启动 Native。"
        actions={
          <>
            <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新列表
            </button>
            <button type="button" className="primary-button" onClick={() => setRegisterOpen(true)}>
              <Plus size={14} aria-hidden="true" />
              登记运行时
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
              <button type="button" className="primary-button" onClick={() => setRegisterOpen(true)}>
                <Plus size={14} aria-hidden="true" />
                登记运行时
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

      {registerOpen ? (
        <RegisterRuntimeDialog
          onClose={() => setRegisterOpen(false)}
          onRegistered={(runtime) => {
            setRegisterOpen(false);
            onChanged();
            onOpenRuntime(runtime.runtimeId);
          }}
        />
      ) : null}
    </section>
  );
}

function RegisterRuntimeDialog({
  onClose,
  onRegistered
}: {
  readonly onClose: () => void;
  readonly onRegistered: (runtime: RuntimeInstallation) => void;
}) {
  const [executablePath, setExecutablePath] = useState('');
  const [kind, setKind] = useState('');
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
            placeholder="/usr/local/bin/opencode"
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
