import { useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, Search } from 'lucide-react';

import type {
  CredentialSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryCandidate,
  RuntimeDiscoveryResult,
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';
import { RuntimeBrandIcon } from './RuntimeBrandIcon.js';
import { RuntimeInstallGuide } from './RuntimeInstallGuide.js';
import {
  DEFAULT_RUNTIME_KIND,
  RUNTIME_KINDS,
  formatPathCompact,
  formatTimestampSafe,
  runtimeDisplayName
} from './runtimeCatalog.js';
import { RuntimeWorkspacePane } from './RuntimeWorkspacePane.js';

interface RuntimesPageProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials?: readonly CredentialSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly discovery: RuntimeDiscoveryResult | null;
  readonly discoveryLoading: boolean;
  readonly discoveryError: string | null;
  readonly onRetry: () => void;
  readonly onRefreshDiscovery: () => void;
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
  return `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${runtime.version || '版本未确认'}`;
}

function discoverySourceLabel(source: RuntimeDiscoveryCandidate['source']): string {
  const labels: Record<RuntimeDiscoveryCandidate['source'], string> = {
    path: 'PATH',
    known_location: '常见本机路径',
    mac_app_bundle: 'macOS 应用包',
    login_shell: '登录 Shell PATH'
  };
  return labels[source];
}

function discoveryNotice(discovery: RuntimeDiscoveryResult | null): {
  readonly tone: StatusTone;
  readonly text: string;
} | null {
  if (discovery === null || discovery.status === 'complete') return null;
  if (discovery.reasonCode === 'login_shell_unavailable') {
    return {
      tone: 'attention',
      text: '登录 Shell 路径补全失败；当前仅列出 PATH 与本机常见位置的结果，不会自动猜测或修改登记。'
    };
  }
  return {
    tone: discovery.status === 'error' ? 'blocked' : 'attention',
    text:
      discovery.status === 'error'
        ? '本机运行时发现未完成；不会自动猜测安装，你仍可显式手动指定可执行文件路径。'
        : '本机运行时发现仅返回部分结果；你可以重新发现或手动指定可执行文件路径。'
  };
}

export function RuntimesPage({
  runtimes,
  configs,
  credentials = [],
  loading,
  error,
  discovery,
  discoveryLoading,
  discoveryError,
  onRetry,
  onRefreshDiscovery,
  onOpenRuntime,
  onOpenRole,
  onOpenRuntimeConfig,
  onOpenRuntimeConfigs,
  onChanged
}: RuntimesPageProps) {
  const [query, setQuery] = useState('');
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string | null>(
    () => runtimes[0]?.runtimeId ?? null
  );
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerPath, setRegisterPath] = useState('');
  const [registerKind, setRegisterKind] = useState(DEFAULT_RUNTIME_KIND);

  useEffect(() => {
    if (runtimes.length === 0) {
      setSelectedRuntimeId(null);
      return;
    }
    setSelectedRuntimeId((current) =>
      current !== null && runtimes.some((item) => item.runtimeId === current)
        ? current
        : runtimes[0]!.runtimeId
    );
  }, [runtimes]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredRuntimes = useMemo(() => {
    if (normalizedQuery === '') return runtimes;
    return runtimes.filter((runtime) => {
      const display = runtimeDisplayName(runtime.kind, runtime.brand).toLowerCase();
      return (
        display.includes(normalizedQuery) ||
        runtime.kind.toLowerCase().includes(normalizedQuery) ||
        runtime.executablePath.toLowerCase().includes(normalizedQuery) ||
        runtime.version.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [normalizedQuery, runtimes]);

  const kindCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const runtime of runtimes) {
      counts.set(runtime.kind, (counts.get(runtime.kind) ?? 0) + 1);
    }
    return counts;
  }, [runtimes]);

  const candidates = discovery?.candidates ?? [];
  const filteredCandidates = useMemo(() => {
    if (normalizedQuery === '') return candidates;
    return candidates.filter((candidate) => {
      const display = runtimeDisplayName(candidate.kind, candidate.brand).toLowerCase();
      return (
        display.includes(normalizedQuery) ||
        candidate.kind.toLowerCase().includes(normalizedQuery) ||
        candidate.executablePath.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [candidates, normalizedQuery]);

  const unlinkedCandidates = useMemo(
    () => filteredCandidates.filter((candidate) => candidate.linkedRuntimeId === undefined),
    [filteredCandidates]
  );

  const selectedRuntime =
    runtimes.find((item) => item.runtimeId === selectedRuntimeId) ?? runtimes[0] ?? null;

  const sameKindRuntimes = useMemo(
    () =>
      selectedRuntime === null
        ? []
        : runtimes.filter((item) => item.kind === selectedRuntime.kind),
    [runtimes, selectedRuntime]
  );

  const partialNotice = discoveryNotice(discovery);
  const showInstallGuide =
    runtimes.length === 0 &&
    !loading &&
    !discoveryLoading &&
    discoveryError === null &&
    discovery !== null &&
    discovery.status === 'complete' &&
    candidates.length === 0;

  const openRegister = (initialPath = '', initialKind = DEFAULT_RUNTIME_KIND) => {
    setRegisterPath(initialPath);
    setRegisterKind(initialKind);
    setRegisterOpen(true);
  };

  return (
    <div className="runtimes-studio" aria-label="运行时工作台">
      <aside className="runtimes-rail" aria-label="本机运行时列表">
        <div className="runtimes-rail__header">
          <h1 className="runtimes-rail__title" tabIndex={-1}>
            运行时
          </h1>
          <div className="runtimes-rail__actions">
            <button
              type="button"
              className="icon-button"
              onClick={onRefreshDiscovery}
              disabled={discoveryLoading}
              aria-label="刷新本机发现"
              title="刷新本机发现"
            >
              <RefreshCw
                size={14}
                className={discoveryLoading ? 'spin' : undefined}
                aria-hidden="true"
              />
            </button>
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
            placeholder="筛选 14 类运行时或路径…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <div className="runtimes-rail__list">
          <div className="runtimes-rail__group-label">
            <span>本机 (macOS)</span>
            <span className="tabular-nums">{filteredRuntimes.length}</span>
          </div>

          {loading && runtimes.length === 0 ? (
            <p className="config-loading" style={{ padding: '8px 6px' }} role="status">
              正在读取运行时…
            </p>
          ) : filteredRuntimes.length === 0 ? (
            <p className="config-muted-block" style={{ margin: '4px 6px' }}>
              {runtimes.length === 0 ? '尚未登记运行时' : '无匹配已登记安装'}
            </p>
          ) : (
            <ul className="runtimes-rail__items" aria-label="已登记运行时">
              {filteredRuntimes.map((runtime) => {
                const isSelected = selectedRuntime?.runtimeId === runtime.runtimeId;
                const displayName = runtimeDisplayName(runtime.kind, runtime.brand);
                const multipleOfKind = (kindCounts.get(runtime.kind) ?? 0) > 1;
                const subtitle = multipleOfKind
                  ? `${runtime.version || '未确认'} · ${formatPathCompact(runtime.executablePath)}`
                  : runtime.version || formatPathCompact(runtime.executablePath);
                return (
                  <li key={runtime.runtimeId}>
                    <button
                      type="button"
                      className={`runtimes-rail__item${isSelected ? ' is-selected' : ''}`}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => setSelectedRuntimeId(runtime.runtimeId)}
                      title={`${displayName} (${runtime.executablePath})`}
                    >
                      <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={16} />
                      <span className="runtimes-rail__item-body">
                        <span className="runtimes-rail__item-name">{displayName}</span>
                        <span className="runtimes-rail__item-sub">{subtitle}</span>
                      </span>
                      <span
                        className="runtimes-rail__status-dot runtimes-rail__status-dot--registered"
                        aria-label="已登记"
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {unlinkedCandidates.length > 0 ? (
            <>
              <div className="runtimes-rail__group-label">
                <span>本机发现 · 未登记</span>
                <span className="tabular-nums">{unlinkedCandidates.length}</span>
              </div>
              <ul className="runtimes-rail__items" aria-label="未登记发现候选">
                {unlinkedCandidates.map((candidate) => {
                  const displayName = runtimeDisplayName(candidate.kind, candidate.brand);
                  const available = candidate.adapter.status === 'available';
                  return (
                    <li key={`${candidate.kind}:${candidate.executablePath}`}>
                      <button
                        type="button"
                        className="runtimes-rail__item"
                        disabled={!available}
                        onClick={() =>
                          available && openRegister(candidate.executablePath, candidate.kind)
                        }
                        title={
                          available
                            ? `点击登记 ${displayName} (${candidate.executablePath})`
                            : `${displayName} 当前适配器暂不支持执行`
                        }
                      >
                        <RuntimeBrandIcon
                          kind={candidate.kind}
                          brand={candidate.brand}
                          size={16}
                        />
                        <span className="runtimes-rail__item-body">
                          <span className="runtimes-rail__item-name">{displayName}</span>
                          <span className="runtimes-rail__item-sub">
                            {formatPathCompact(candidate.executablePath)}
                          </span>
                        </span>
                        <span
                          className={`runtimes-rail__status-dot ${
                            available
                              ? 'runtimes-rail__status-dot--candidate'
                              : 'runtimes-rail__status-dot--unsupported'
                          }`}
                          aria-label={available ? '可登记' : '暂不支持执行'}
                        />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
        </div>
      </aside>

      <section className="runtimes-stage" aria-label="运行时详情与用量">
        {error ? <ErrorNotice message={error} onRetry={onRetry} /> : null}

        {loading && runtimes.length === 0 ? (
          <LoadingState label="正在读取已登记运行时…" />
        ) : selectedRuntime !== null ? (
          <RuntimeWorkspacePane
            key={selectedRuntime.runtimeId}
            runtime={selectedRuntime}
            sameKindRuntimes={sameKindRuntimes}
            configs={configs}
            credentials={credentials}
            headingLevel="h2"
            onSelectRuntime={setSelectedRuntimeId}
            onOpenRuntimeDetail={onOpenRuntime}
            {...(onOpenRole === undefined ? {} : { onOpenRole })}
            {...(onOpenRuntimeConfig === undefined ? {} : { onOpenRuntimeConfig })}
            {...(onOpenRuntimeConfigs === undefined ? {} : { onOpenRuntimeConfigs })}
          />
        ) : null}

        {/* Passive Discovery Section */}
        <div
          className="runtimes-stage__inner"
          style={{ marginTop: selectedRuntime !== null ? 20 : 0 }}
        >
          <section className="editorial-sheet" aria-label="发现的本机运行时">
            <div className="editorial-sheet__section">
              <div className="editorial-sheet__header">
                <div>
                  <h2>发现的本机运行时</h2>
                  <p>
                    仅被动扫描本机可执行文件位置，不自动探测版本、不检查账号，也不自动写入登记。同类多路径安装保持独立身份。
                  </p>
                </div>
                <div className="config-page__actions">
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={onRefreshDiscovery}
                    disabled={discoveryLoading}
                  >
                    <RefreshCw
                      size={13}
                      className={discoveryLoading ? 'spin' : undefined}
                      aria-hidden="true"
                    />
                    刷新发现
                  </button>
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => openRegister('', DEFAULT_RUNTIME_KIND)}
                  >
                    <Plus size={13} aria-hidden="true" />
                    手动指定路径
                  </button>
                </div>
              </div>

              {discoveryError ? (
                <ErrorNotice
                  message={discoveryError}
                  onRetry={onRefreshDiscovery}
                  retryLabel="重新发现"
                />
              ) : null}

              {partialNotice ? (
                <div
                  className={`config-notice config-notice--${
                    partialNotice.tone === 'blocked' ? 'error' : 'attention'
                  }`}
                  role="status"
                >
                  <span>{partialNotice.text}</span>
                </div>
              ) : null}

              {discoveryLoading && discovery === null ? (
                <LoadingState label="正在扫描本机运行时…" />
              ) : filteredCandidates.length === 0 ? (
                <>
                  <EmptyState
                    title="未发现本机运行时"
                    description={
                      discovery?.observedAt
                        ? `上次扫描于 ${formatTimestampSafe(discovery.observedAt) ?? discovery.observedAt}。你可以手动指定绝对路径登记任一受支持的 CLI。`
                        : '暂未在 PATH 或常见位置发现本机运行时；你可以手动指定绝对路径登记。'
                    }
                  />
                  {showInstallGuide ? <RuntimeInstallGuide /> : null}
                </>
              ) : (
                <ul className="discovery-rows">
                  {filteredCandidates.map((candidate) => {
                    const displayName = runtimeDisplayName(candidate.kind, candidate.brand);
                    const available = candidate.adapter.status === 'available';
                    const linkedId = candidate.linkedRuntimeId;
                    return (
                      <li
                        className="discovery-row"
                        key={`${candidate.kind}:${candidate.executablePath}`}
                      >
                        <div className="discovery-row__identity">
                          <RuntimeBrandIcon
                            kind={candidate.kind}
                            brand={candidate.brand}
                            size={18}
                          />
                          <div className="discovery-row__text">
                            <div className="discovery-row__title">
                              <span>{displayName}</span>
                              <StatusBadge tone="neutral">
                                {discoverySourceLabel(candidate.source)}
                              </StatusBadge>
                              {candidate.version ? (
                                <span className="config-badge tabular-nums">
                                  {candidate.version}
                                </span>
                              ) : null}
                              {candidate.suggestedMinVersion ? (
                                <span className="config-badge tabular-nums">
                                  建议 ≥ {candidate.suggestedMinVersion}
                                </span>
                              ) : null}
                              {linkedId ? (
                                <StatusBadge tone="complete">已登记</StatusBadge>
                              ) : available ? (
                                <StatusBadge tone="attention">未登记</StatusBadge>
                              ) : (
                                <StatusBadge tone="neutral">适配器未开放</StatusBadge>
                              )}
                            </div>
                            <span className="discovery-row__path">
                              {candidate.executablePath}
                            </span>
                          </div>
                        </div>

                        <div>
                          {linkedId ? (
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={() => onOpenRuntime(linkedId)}
                            >
                              已登记 · 打开
                            </button>
                          ) : available ? (
                            <button
                              type="button"
                              className="primary-button"
                              onClick={() =>
                                openRegister(candidate.executablePath, candidate.kind)
                              }
                            >
                              登记此安装
                            </button>
                          ) : (
                            <button type="button" className="quiet-button" disabled>
                              暂不支持执行
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>
      </section>

      {registerOpen ? (
        <RegisterRuntimeDialog
          initialExecutablePath={registerPath}
          initialKind={registerKind}
          onClose={() => setRegisterOpen(false)}
          onRegistered={(runtime) => {
            setRegisterOpen(false);
            setSelectedRuntimeId(runtime.runtimeId);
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
      description="仅在你确认提交时运行版本探测并写入安装记录；同类不同路径将作为独立运行时保存。"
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
