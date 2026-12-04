import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, RefreshCw, Search } from 'lucide-react';

import type {
  CredentialSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { EmptyState, ErrorNotice, LoadingState } from '../config/layout.js';
import { RuntimeBrandIcon } from './RuntimeBrandIcon.js';
import { RuntimeInstallGuide } from './RuntimeInstallGuide.js';
import {
  DEFAULT_RUNTIME_KIND,
  RUNTIME_KINDS,
  classifyInstallationOrigin,
  formatRuntimeVersion,
  formatTimestampSafe,
  groupRuntimesByKind,
  runtimeDisplayName
} from './runtimeCatalog.js';
import { RuntimeWorkspacePane } from './RuntimeWorkspacePane.js';

interface RuntimesPageProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials?: readonly CredentialSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly syncing?: boolean;
  readonly syncError?: string | null;
  readonly lastSyncedAt?: string | null;
  readonly onRetry: () => void;
  readonly onSyncRuntimes?: () => Promise<void> | void;
  readonly onSetPreferredRuntime?: (kind: string, runtimeId: string) => Promise<void> | void;
  readonly onOpenRuntime: (runtimeId: string) => void;
  readonly onOpenRole?: (roleId: string) => void;
  readonly onOpenRuntimeConfig?: (runtimeConfigId: string) => void;
  readonly onOpenRuntimeConfigs?: () => void;
  readonly onChanged: () => void;
}

export function capabilityCounts(runtime: RuntimeInstallation): {
  readonly supported: number;
  readonly unconfirmed: number;
  readonly unsupported: number;
} {
  let supported = 0;
  let unconfirmed = 0;
  let unsupported = 0;
  for (const capability of Object.values(runtime.capabilities)) {
    if (capability.status === 'supported') supported += 1;
    else if (capability.status === 'unsupported') unsupported += 1;
    else unconfirmed += 1;
  }
  return { supported, unconfirmed, unsupported };
}

export function runtimeTitle(runtime: RuntimeInstallation): string {
  return `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`;
}

export function RuntimesPage({
  runtimes,
  runtimePreferences = {},
  configs,
  credentials = [],
  loading,
  error,
  syncing = false,
  syncError = null,
  lastSyncedAt = null,
  onRetry,
  onSyncRuntimes,
  onSetPreferredRuntime,
  onOpenRuntime,
  onOpenRole,
  onOpenRuntimeConfig,
  onOpenRuntimeConfigs,
  onChanged
}: RuntimesPageProps) {
  const [query, setQuery] = useState('');
  const [selectedKind, setSelectedKind] = useState<string | null>(null);
  const [selectedRuntimeByKind, setSelectedRuntimeByKind] = useState<
    Readonly<Record<string, string>>
  >({});
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerPath, setRegisterPath] = useState('');
  const [registerKind, setRegisterKind] = useState(DEFAULT_RUNTIME_KIND);
  const autoSyncTriggeredRef = useRef(false);

  const brandGroups = useMemo(
    () => groupRuntimesByKind(runtimes, runtimePreferences),
    [runtimePreferences, runtimes]
  );

  // Auto-sync once when the initial runtime list is empty (with re-entrancy & unmount safety).
  useEffect(() => {
    if (
      loading ||
      syncing ||
      error !== null ||
      runtimes.length > 0 ||
      autoSyncTriggeredRef.current ||
      !onSyncRuntimes
    ) {
      return;
    }
    autoSyncTriggeredRef.current = true;
    void onSyncRuntimes();
  }, [error, loading, onSyncRuntimes, runtimes.length, syncing]);

  useEffect(() => {
    if (brandGroups.length === 0) {
      setSelectedKind(null);
      return;
    }
    setSelectedKind((current) =>
      current !== null && brandGroups.some((group) => group.kind === current)
        ? current
        : brandGroups[0]!.kind
    );
  }, [brandGroups]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (normalizedQuery === '') return brandGroups;
    return brandGroups.filter((group) => {
      if (
        group.displayName.toLowerCase().includes(normalizedQuery) ||
        group.kind.toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
      return group.installations.some((inst) => {
        const origin = classifyInstallationOrigin(inst.executablePath).label.toLowerCase();
        return (
          inst.version.toLowerCase().includes(normalizedQuery) ||
          origin.includes(normalizedQuery)
        );
      });
    });
  }, [brandGroups, normalizedQuery]);

  const selectedGroup =
    brandGroups.find((group) => group.kind === selectedKind) ?? brandGroups[0] ?? null;

  const selectedRuntime = useMemo(() => {
    if (selectedGroup === null) return null;
    const pinnedViewId = selectedRuntimeByKind[selectedGroup.kind];
    if (pinnedViewId !== undefined) {
      const found = selectedGroup.installations.find((item) => item.runtimeId === pinnedViewId);
      if (found) return found;
    }
    return selectedGroup.preferred;
  }, [selectedGroup, selectedRuntimeByKind]);

  const openRegister = (initialPath = '', initialKind = DEFAULT_RUNTIME_KIND) => {
    setRegisterPath(initialPath);
    setRegisterKind(initialKind);
    setRegisterOpen(true);
  };

  const handleSelectRuntimeInBrand = (runtimeId: string) => {
    const match = runtimes.find((item) => item.runtimeId === runtimeId);
    if (!match) return;
    setSelectedKind(match.kind);
    setSelectedRuntimeByKind((prev) => ({ ...prev, [match.kind]: match.runtimeId }));
  };

  return (
    <div className="runtimes-studio" aria-label="运行时工作台">
      <aside className="runtimes-rail" aria-label="本机运行时品牌列表">
        <div className="runtimes-rail__header">
          <h1 className="runtimes-rail__title" tabIndex={-1}>
            运行时
          </h1>
          <div className="runtimes-rail__actions">
            {onSyncRuntimes ? (
              <button
                type="button"
                className="icon-button"
                onClick={() => void onSyncRuntimes()}
                disabled={syncing}
                aria-label="同步本机运行时"
                title="扫描并同步本机已安装的 CLI"
              >
                <RefreshCw
                  size={14}
                  className={syncing ? 'spin' : undefined}
                  aria-hidden="true"
                />
              </button>
            ) : null}
            <button
              type="button"
              className="quiet-button"
              onClick={() => openRegister('', DEFAULT_RUNTIME_KIND)}
              style={{ minHeight: 28, padding: '0 8px', fontSize: 12 }}
            >
              <Plus size={13} aria-hidden="true" />
              登记
            </button>
          </div>
        </div>

        <label className="runtimes-rail__search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索运行时"
            placeholder="筛选本机已安装的 CLI…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <div className="runtimes-rail__list">
          <div className="runtimes-rail__group-label">
            <span>本机 CLI 品牌</span>
            <span className="tabular-nums">{filteredGroups.length}</span>
          </div>

          {(loading || syncing) && brandGroups.length === 0 ? (
            <p className="config-loading" style={{ padding: '8px 6px' }} role="status">
              {syncing ? '正在同步本机 CLI…' : '正在读取运行时…'}
            </p>
          ) : filteredGroups.length === 0 ? (
            <p className="config-muted-block" style={{ margin: '4px 6px' }}>
              {brandGroups.length === 0 ? '尚未检测到已安装 CLI' : '无匹配 CLI 品牌'}
            </p>
          ) : (
            <ul className="runtimes-rail__items" aria-label="已安装运行时品牌">
              {filteredGroups.map((group) => {
                const isSelected = selectedGroup?.kind === group.kind;
                const preferredOrigin = classifyInstallationOrigin(
                  group.preferred.executablePath
                ).label;
                const subtitle = `${formatRuntimeVersion(group.preferred.version)} · ${preferredOrigin}`;
                const multiCount = group.installations.length;
                return (
                  <li key={group.kind}>
                    <button
                      type="button"
                      className={`runtimes-rail__item${isSelected ? ' is-selected' : ''}`}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => setSelectedKind(group.kind)}
                      title={`${group.displayName} · ${subtitle}`}
                    >
                      <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={16} />
                      <span className="runtimes-rail__item-body">
                        <span className="runtimes-rail__item-name">{group.displayName}</span>
                        <span className="runtimes-rail__item-sub">{subtitle}</span>
                      </span>
                      {multiCount > 1 ? (
                        <span className="runtimes-rail__count-badge tabular-nums">
                          {multiCount} 个版本
                        </span>
                      ) : (
                        <span
                          className="runtimes-rail__status-dot runtimes-rail__status-dot--registered"
                          aria-label="已就绪"
                        />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <section className="runtimes-stage" aria-label="运行时详情与用量">
        {error ? (
          <div className="runtimes-stage__inner" style={{ marginBottom: 14 }}>
            <ErrorNotice message={error} onRetry={onRetry} />
          </div>
        ) : null}

        {syncError ? (
          <div className="runtimes-stage__inner" style={{ marginBottom: 14 }}>
            <ErrorNotice
              message={`同步本机运行时失败：${syncError}`}
              {...(onSyncRuntimes ? { onRetry: () => void onSyncRuntimes(), retryLabel: '重新同步' } : {})}
            />
          </div>
        ) : null}

        {(loading || syncing) && brandGroups.length === 0 ? (
          <div className="runtimes-stage__inner">
            <LoadingState
              label={syncing ? '正在同步本机已安装的 CLI 运行时…' : '正在读取运行时…'}
            />
          </div>
        ) : selectedGroup !== null && selectedRuntime !== null ? (
          <RuntimeWorkspacePane
            key={selectedGroup.kind}
            runtime={selectedRuntime}
            sameKindRuntimes={selectedGroup.installations}
            preferredRuntimeId={selectedGroup.preferred.runtimeId}
            configs={configs}
            credentials={credentials}
            headingLevel="h2"
            onSelectRuntime={handleSelectRuntimeInBrand}
            {...(onSetPreferredRuntime === undefined ? {} : { onSetPreferredRuntime })}
            onOpenRuntimeDetail={onOpenRuntime}
            {...(onOpenRole === undefined ? {} : { onOpenRole })}
            {...(onOpenRuntimeConfig === undefined ? {} : { onOpenRuntimeConfig })}
            {...(onOpenRuntimeConfigs === undefined ? {} : { onOpenRuntimeConfigs })}
          />
        ) : (
          <div className="runtimes-stage__inner">
            <section className="editorial-sheet" aria-label="未检测到本机运行时">
              <div className="editorial-sheet__section">
                <EmptyState
                  title="暂未检测到本机 CLI 运行时"
                  description={
                    lastSyncedAt
                      ? `上次同步于 ${formatTimestampSafe(lastSyncedAt) ?? lastSyncedAt}。安装任一受支持的 CLI 后点击同步，或手动指定可执行文件绝对路径。`
                      : '当前工作台未发现已安装的 CLI；你可以重新同步本机环境，或手动登记自定义路径。'
                  }
                  action={
                    <div className="config-page__actions">
                      {onSyncRuntimes ? (
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => void onSyncRuntimes()}
                          disabled={syncing}
                        >
                          <RefreshCw
                            size={13}
                            className={syncing ? 'spin' : undefined}
                            aria-hidden="true"
                          />
                          同步本机 CLI
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="quiet-button"
                        onClick={() => openRegister('', DEFAULT_RUNTIME_KIND)}
                      >
                        <Plus size={13} aria-hidden="true" />
                        手动登记路径
                      </button>
                    </div>
                  }
                />
                <RuntimeInstallGuide />
              </div>
            </section>
          </div>
        )}
      </section>

      {registerOpen ? (
        <RegisterRuntimeDialog
          initialExecutablePath={registerPath}
          initialKind={registerKind}
          onClose={() => setRegisterOpen(false)}
          onRegistered={(runtime) => {
            setRegisterOpen(false);
            setSelectedKind(runtime.kind);
            setSelectedRuntimeByKind((prev) => ({
              ...prev,
              [runtime.kind]: runtime.runtimeId
            }));
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

function RegisterRuntimeDialog({
  initialExecutablePath,
  initialKind,
  onClose,
  onRegistered
}: {
  readonly initialExecutablePath: string;
  readonly initialKind: string;
  readonly onClose: () => void;
  readonly onRegistered: (runtime: RuntimeInstallation) => void;
}) {
  const [executablePath, setExecutablePath] = useState(initialExecutablePath);
  const [kind, setKind] = useState(initialKind || DEFAULT_RUNTIME_KIND);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    if (executablePath.trim() === '') {
      setError('请填写本机可执行文件的绝对路径。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const runtime = await chatApi.registerRuntime(executablePath.trim(), kind);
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
      description="仅在你确认提交时运行版本探测并写入安装记录；同类不同路径将作为独立版本保留。"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void submit()}
            disabled={busy}
          >
            {busy ? '正在探测版本…' : '登记并探测版本'}
          </button>
        </>
      }
    >
      <div className="config-form">
        {error ? <ErrorNotice message={error} /> : null}
        <label className="field">
          <span>运行时类型</span>
          <select value={kind} onChange={(event) => setKind(event.target.value)} disabled={busy}>
            {RUNTIME_KINDS.map((entry) => (
              <option key={entry.kind} value={entry.kind}>
                {entry.displayName} ({entry.primaryCommand})
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>可执行文件绝对路径</span>
          <input
            value={executablePath}
            onChange={(event) => setExecutablePath(event.target.value)}
            placeholder="/usr/local/bin/opencode"
            spellCheck={false}
            disabled={busy}
            autoFocus
          />
        </label>
      </div>
    </Dialog>
  );
}
