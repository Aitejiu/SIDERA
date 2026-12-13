import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  ArrowUpCircle,
  BarChart3,
  Check,
  Clock,
  Loader2,
  Plus,
  RefreshCw,
  Search
} from 'lucide-react';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  RuntimeUpdateExecutionResult,
  RuntimeUpdateJobSnapshot
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { EmptyState, ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { RuntimeBrandIcon } from './RuntimeBrandIcon.js';
import { RuntimeInstallGuide } from './RuntimeInstallGuide.js';
import { RuntimeUsageDashboard } from './RuntimeUsageDashboard.js';
import {
  DEFAULT_RUNTIME_KIND,
  RUNTIME_KINDS,
  classifyInstallationOrigin,
  formatRuntimeVersion,
  formatTimestampSafe,
  groupRuntimesByKind,
  runtimeDisplayName,
  selectVisibleBrandInstallations
} from './runtimeCatalog.js';
import { RuntimeWorkspacePane } from './RuntimeWorkspacePane.js';
import {
  clearRuntimeHubUpdates,
  getRuntimeHubSnapshot,
  reconcileRuntimeHubParentProps,
  refreshRuntimeHubUpdates,
  registerRuntimeHubChangedCallback,
  startRuntimeHubBatchUpdate,
  subscribeRuntimeHub
} from './runtimeHubStore.js';
import { expandHomeInput } from '../chat/recentWorkspaces.js';

interface RuntimesPageProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly settingPreferredKinds?: ReadonlySet<string>;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials?: readonly CredentialSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly onCreateAgentForRuntime?: (
    runtimeId: string,
    model?: { readonly providerId: string; readonly modelId: string }
  ) => void;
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

export function runtimeTitle(runtime: RuntimeInstallation): string {
  return `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`;
}

export function RuntimesPage({
  runtimes,
  runtimePreferences = {},
  settingPreferredKinds,
  configs,
  credentials = [],
  roles = [],
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  onCreateAgentForRuntime,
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
  onChanged
}: RuntimesPageProps) {
  const hub = useSyncExternalStore(subscribeRuntimeHub, getRuntimeHubSnapshot);
  const [query, setQuery] = useState('');
  const [selectedTarget, setSelectedTarget] = useState<'all' | string | null>(() =>
    runtimes.length > 0 ? 'all' : null
  );
  const [selectedRuntimeByKind, setSelectedRuntimeByKind] = useState<
    Readonly<Record<string, string>>
  >({});
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerPath, setRegisterPath] = useState('');
  const [registerKind, setRegisterKind] = useState(DEFAULT_RUNTIME_KIND);

  useEffect(() => registerRuntimeHubChangedCallback(onChanged), [onChanged]);

  useEffect(() => {
    reconcileRuntimeHubParentProps(runtimes, runtimePreferences);
  }, [runtimePreferences, runtimes]);

  const effectiveRuntimes = useMemo(() => {
    if (Object.keys(hub.optimisticInstallations).length === 0) return runtimes;
    const merged = runtimes.map((item) => hub.optimisticInstallations[item.runtimeId] ?? item);
    const seen = new Set(merged.map((item) => item.runtimeId));
    for (const extra of Object.values(hub.optimisticInstallations)) {
      if (!seen.has(extra.runtimeId)) merged.push(extra);
    }
    return merged;
  }, [hub.optimisticInstallations, runtimes]);

  const effectivePreferences = useMemo(
    () =>
      Object.keys(hub.optimisticPreferences).length === 0
        ? runtimePreferences
        : { ...runtimePreferences, ...hub.optimisticPreferences },
    [hub.optimisticPreferences, runtimePreferences]
  );

  const runtimesUpdateSignature = useMemo(
    () =>
      runtimes
        .map((item) => `${item.runtimeId}:${item.version}`)
        .sort()
        .join('|'),
    [runtimes]
  );

  useEffect(() => {
    if (runtimes.length === 0) {
      clearRuntimeHubUpdates();
      return;
    }
    void refreshRuntimeHubUpdates({ refresh: false });
  }, [runtimes.length, runtimesUpdateSignature]);

  const brandGroups = useMemo(
    () => groupRuntimesByKind(effectiveRuntimes, effectivePreferences),
    [effectivePreferences, effectiveRuntimes]
  );

  const visibleByKind = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly visible: readonly RuntimeInstallation[];
        readonly hidden: readonly RuntimeInstallation[];
      }
    >();
    for (const group of brandGroups) {
      const pinnedId = selectedRuntimeByKind[group.kind];
      const redirectedId =
        pinnedId !== undefined
          ? (hub.jobsByRuntimeId[pinnedId]?.updatedRuntimeId ?? pinnedId)
          : undefined;
      map.set(
        group.kind,
        selectVisibleBrandInstallations({
          installations: group.installations,
          preferredRuntimeId: group.preferred.runtimeId,
          configs,
          roles,
          ...(redirectedId !== undefined ? { activeRuntimeId: redirectedId } : {})
        })
      );
    }
    return map;
  }, [brandGroups, configs, hub.jobsByRuntimeId, roles, selectedRuntimeByKind]);

  const brandAgentCounts = useMemo(() => {
    const configById = new Map(configs.map((config) => [config.runtimeConfigId, config]));
    const kindByRuntimeId = new Map(
      effectiveRuntimes.map((runtime) => [runtime.runtimeId, runtime.kind] as const)
    );
    const counts = new Map<string, number>();
    for (const role of roles) {
      if (role.archived) continue;
      const config =
        role.runtimeConfigId === undefined ? undefined : configById.get(role.runtimeConfigId);
      const kind =
        config?.runtimeId === undefined ? undefined : kindByRuntimeId.get(config.runtimeId);
      if (kind === undefined) continue;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    return counts;
  }, [configs, effectiveRuntimes, roles]);

  const runtimeReady = (runtimeId: string): {
    readonly tone: string;
    readonly label: string;
  } => {
    const status = runtimeStatuses[runtimeId]?.auth?.status;
    if (status === 'present') return { tone: 'is-ready', label: '已就绪' };
    if (status === 'absent' || status === 'invalid') {
      return { tone: 'is-attention', label: '待登录' };
    }
    return { tone: '', label: '未核验' };
  };

  useEffect(() => {
    if (brandGroups.length === 0) {
      setSelectedTarget(null);
      return;
    }
    setSelectedTarget((current) => {
      if (current === null || current === 'all') return 'all';
      return brandGroups.some((group) => group.kind === current) ? current : 'all';
    });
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
      const visible = visibleByKind.get(group.kind)?.visible ?? group.installations;
      return visible.some((inst) => {
        const origin = classifyInstallationOrigin(inst.executablePath).label.toLowerCase();
        return (
          inst.version.toLowerCase().includes(normalizedQuery) ||
          origin.includes(normalizedQuery)
        );
      });
    });
  }, [brandGroups, normalizedQuery, visibleByKind]);

  const isOverviewSelected = brandGroups.length > 0 && selectedTarget === 'all';

  const selectedGroup =
    isOverviewSelected || selectedTarget === null
      ? null
      : (brandGroups.find((group) => group.kind === selectedTarget) ?? null);

  const selectedVisibleInstallations = useMemo(() => {
    if (selectedGroup === null) return [];
    return visibleByKind.get(selectedGroup.kind)?.visible ?? selectedGroup.installations;
  }, [selectedGroup, visibleByKind]);

  const selectedRuntime = useMemo(() => {
    if (selectedGroup === null) return null;
    const pinnedViewId = selectedRuntimeByKind[selectedGroup.kind];
    if (pinnedViewId !== undefined) {
      const redirectedId = hub.jobsByRuntimeId[pinnedViewId]?.updatedRuntimeId ?? pinnedViewId;
      const found = selectedVisibleInstallations.find((item) => item.runtimeId === redirectedId);
      if (found) return found;
    }
    return selectedGroup.preferred;
  }, [hub.jobsByRuntimeId, selectedGroup, selectedRuntimeByKind, selectedVisibleInstallations]);

  const openRegister = (initialPath = '', initialKind = DEFAULT_RUNTIME_KIND) => {
    setRegisterPath(initialPath);
    setRegisterKind(initialKind);
    setRegisterOpen(true);
  };

  const handleSelectRuntimeInBrand = (runtimeId: string) => {
    const match = effectiveRuntimes.find((item) => item.runtimeId === runtimeId);
    if (!match) return;
    setSelectedTarget(match.kind);
    setSelectedRuntimeByKind((prev) => ({ ...prev, [match.kind]: match.runtimeId }));
  };

  const handleUpdateCompleted = useCallback((result: RuntimeUpdateExecutionResult) => {
    if (result.updatedRuntimeId !== result.runtimeId) {
      setSelectedRuntimeByKind((prev) => {
        const currentPinned = prev[result.installation.kind];
        if (currentPinned !== undefined && currentPinned !== result.runtimeId) {
          return prev;
        }
        return {
          ...prev,
          [result.installation.kind]: result.updatedRuntimeId
        };
      });
    }
  }, []);

  // Unique background jobs across all runtimes (deduplicated by jobId).
  const uniqueJobs = useMemo<readonly RuntimeUpdateJobSnapshot[]>(() => {
    const byJobId = new Map<string, RuntimeUpdateJobSnapshot>();
    for (const job of Object.values(hub.jobsByRuntimeId)) {
      byJobId.set(job.jobId, job);
    }
    const order: Record<RuntimeUpdateJobSnapshot['status'], number> = {
      running: 0,
      queued: 1,
      failed: 2,
      succeeded: 3
    };
    return [...byJobId.values()].sort(
      (left, right) =>
        order[left.status] - order[right.status] || right.queuedAt.localeCompare(left.queuedAt)
    );
  }, [hub.jobsByRuntimeId]);

  const activeJobsCount = useMemo(
    () => uniqueJobs.filter((job) => job.status === 'running' || job.status === 'queued').length,
    [uniqueJobs]
  );

  // Only visible installations participate in batch updates and updatable count.
  const batchUpdatableIds = useMemo(() => {
    const ids: string[] = [];
    for (const group of brandGroups) {
      const visible = visibleByKind.get(group.kind)?.visible ?? group.installations;
      for (const inst of visible) {
        const info = hub.updatesById[inst.runtimeId];
        const job = hub.jobsByRuntimeId[inst.runtimeId];
        const isBusy = job?.status === 'running' || job?.status === 'queued';
        if (
          !isBusy &&
          info?.updateAvailable === true &&
          info.canOneClickUpdate === true
        ) {
          ids.push(inst.runtimeId);
        }
      }
    }
    return ids;
  }, [brandGroups, hub.jobsByRuntimeId, hub.updatesById, visibleByKind]);

  const updatableCount = useMemo(
    () =>
      filteredGroups.filter((group) => {
        const visible = visibleByKind.get(group.kind)?.visible ?? group.installations;
        return visible.some((inst) => hub.updatesById[inst.runtimeId]?.updateAvailable === true);
      }).length,
    [filteredGroups, hub.updatesById, visibleByKind]
  );

  const totalVisibleInstallations = useMemo(() => {
    let count = 0;
    for (const group of brandGroups) {
      count += (visibleByKind.get(group.kind)?.visible ?? group.installations).length;
    }
    return count;
  }, [brandGroups, visibleByKind]);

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
            {effectiveRuntimes.length > 0 ? (
              <button
                type="button"
                className="icon-button"
                onClick={() => void refreshRuntimeHubUpdates({ refresh: true })}
                disabled={hub.checkingUpdates || syncing}
                aria-label="检查运行时版本更新"
                title="检查更新"
              >
                {hub.checkingUpdates ? (
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                ) : (
                  <ArrowUpCircle size={14} aria-hidden="true" />
                )}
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
          {brandGroups.length > 0 ? (
            <div className="runtimes-rail__overview-wrap">
              <button
                type="button"
                className={`runtimes-rail__item runtimes-rail__item--overview${
                  isOverviewSelected ? ' is-selected' : ''
                }`}
                aria-current={isOverviewSelected ? 'true' : undefined}
                onClick={() => setSelectedTarget('all')}
              >
                <span className="runtimes-rail__overview-icon" aria-hidden="true">
                  <BarChart3 size={15} />
                </span>
                <span className="runtimes-rail__item-body">
                  <span className="runtimes-rail__item-name">
                    <span className="runtimes-rail__item-name-text">全部运行时汇总</span>
                  </span>
                  <span className="runtimes-rail__item-sub">
                    {brandGroups.length} 个品牌 · 跨运行时费用与趋势
                  </span>
                </span>
              </button>

              {batchUpdatableIds.length > 0 || activeJobsCount > 0 ? (
                <button
                  type="button"
                  className="primary-button runtimes-rail__batch-btn"
                  disabled={hub.batchStarting || (batchUpdatableIds.length === 0 && activeJobsCount > 0)}
                  onClick={() => void startRuntimeHubBatchUpdate(batchUpdatableIds)}
                >
                  {hub.batchStarting || activeJobsCount > 0 ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <ArrowUpCircle size={13} aria-hidden="true" />
                  )}
                  {activeJobsCount > 0 && batchUpdatableIds.length === 0
                    ? `批量更新中 (${activeJobsCount})`
                    : `全部更新 (${batchUpdatableIds.length})`}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="runtimes-rail__group-label">
            <span>本机 CLI 品牌</span>
            <span className="runtimes-rail__group-meta">
              {updatableCount > 0 ? (
                <span className="runtime-update-summary-pill tabular-nums">
                  {updatableCount} 个可更新
                </span>
              ) : null}
              <span className="tabular-nums">{filteredGroups.length}</span>
            </span>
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
                const isSelected = !isOverviewSelected && selectedGroup?.kind === group.kind;
                const visibleInstallations =
                  visibleByKind.get(group.kind)?.visible ?? group.installations;
                const preferredOrigin = classifyInstallationOrigin(
                  group.preferred.executablePath
                ).label;
                const subtitle = `${formatRuntimeVersion(group.preferred.version)} · ${preferredOrigin}`;
                const multiCount = visibleInstallations.length;
                const agentCount = brandAgentCounts.get(group.kind) ?? 0;
                const ready = runtimeReady(group.preferred.runtimeId);
                const preferredUpdate = hub.updatesById[group.preferred.runtimeId];
                const hasPreferredUpdate =
                  preferredUpdate?.updateAvailable === true &&
                  preferredUpdate.latestVersion !== null;
                const hasOtherUpdate = visibleInstallations.some(
                  (inst) =>
                    inst.runtimeId !== group.preferred.runtimeId &&
                    hub.updatesById[inst.runtimeId]?.updateAvailable === true
                );
                const brandJobs = visibleInstallations
                  .map((inst) => hub.jobsByRuntimeId[inst.runtimeId])
                  .filter((job): job is RuntimeUpdateJobSnapshot => job !== undefined);
                const hasRunningJob = brandJobs.some((job) => job.status === 'running');
                const hasQueuedJob =
                  !hasRunningJob && brandJobs.some((job) => job.status === 'queued');
                const hasSucceededJob =
                  !hasRunningJob &&
                  !hasQueuedJob &&
                  !hasPreferredUpdate &&
                  !hasOtherUpdate &&
                  brandJobs.some((job) => job.status === 'succeeded');
                const hasBadges =
                  hasRunningJob ||
                  hasQueuedJob ||
                  hasSucceededJob ||
                  hasPreferredUpdate ||
                  hasOtherUpdate ||
                  agentCount > 0 ||
                  multiCount > 1;
                return (
                  <li key={group.kind}>
                    <button
                      type="button"
                      className={`runtimes-rail__item${isSelected ? ' is-selected' : ''}`}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => setSelectedTarget(group.kind)}
                      title={`${group.displayName} · ${subtitle} · ${ready.label}${
                        agentCount > 0 ? ` · ${agentCount} 个智能体` : ''
                      }`}
                    >
                      <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={16} />
                      <span className="runtimes-rail__item-body">
                        <span className="runtimes-rail__item-name">
                          <span className="runtimes-rail__item-name-text">
                            {group.displayName}
                          </span>
                          <span
                            className={`runtime-choice__dot ${ready.tone}`.trim()}
                            title={ready.label}
                            aria-label={ready.label}
                          />
                        </span>
                        <span className="runtimes-rail__item-sub">{subtitle}</span>
                      </span>
                      {hasBadges ? (
                        <span className="runtimes-rail__item-badges">
                          {hasRunningJob ? (
                            <span className="runtime-update-pill runtime-update-pill--running">
                              正在更新…
                            </span>
                          ) : hasQueuedJob ? (
                            <span className="runtime-update-pill runtime-update-pill--queued">
                              排队中…
                            </span>
                          ) : hasPreferredUpdate ? (
                            <span className="runtime-update-pill tabular-nums">
                              可更新 v{preferredUpdate!.latestVersion!.replace(/^v/i, '')}
                            </span>
                          ) : hasOtherUpdate ? (
                            <span className="runtime-update-pill runtime-update-pill--secondary">
                              含可更新
                            </span>
                          ) : hasSucceededJob ? (
                            <span className="runtime-update-pill runtime-update-pill--done">
                              已更新
                            </span>
                          ) : null}
                          {agentCount > 0 ? (
                            <span className="runtimes-rail__agents tabular-nums">
                              {agentCount} 个智能体
                            </span>
                          ) : null}
                          {multiCount > 1 ? (
                            <span className="runtimes-rail__count-badge tabular-nums">
                              {multiCount} 个版本
                            </span>
                          ) : null}
                        </span>
                      ) : null}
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
              {...(onSyncRuntimes
                ? { onRetry: () => void onSyncRuntimes(), retryLabel: '重新同步' }
                : {})}
            />
          </div>
        ) : null}

        {hub.updateCheckError ? (
          <div className="runtimes-stage__inner" style={{ marginBottom: 14 }}>
            <ErrorNotice
              message={`检查版本更新失败：${hub.updateCheckError}`}
              onRetry={() => void refreshRuntimeHubUpdates({ refresh: true })}
              retryLabel="重试检查"
            />
          </div>
        ) : null}

        {(loading || syncing) && brandGroups.length === 0 ? (
          <div className="runtimes-stage__inner">
            <LoadingState
              label={syncing ? '正在同步本机已安装的 CLI 运行时…' : '正在读取运行时…'}
            />
          </div>
        ) : isOverviewSelected ? (
          <div className="runtimes-stage__inner">
            <section className="editorial-sheet" aria-label="全部运行时汇总概览">
              <div className="editorial-sheet__section">
                <div className="runtime-hero">
                  <div className="runtime-hero__identity">
                    <span className="runtimes-overview-hero__icon" aria-hidden="true">
                      <BarChart3 size={22} />
                    </span>
                    <div className="runtime-hero__text">
                      <div className="runtime-hero__titleline">
                        <h2>全部运行时汇总</h2>
                        <span className="runtime-hero__origin tabular-nums">
                          {brandGroups.length} 个品牌 · {totalVisibleInstallations} 个活跃版本
                        </span>
                      </div>
                      <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>
                        统一查看本机全部 CLI 品牌的等价费用、对话与请求数、多模型堆叠趋势，并跨包管理器并行批量升级。
                      </p>
                    </div>
                  </div>
                  <div className="runtime-hero__actions">
                    {batchUpdatableIds.length > 0 || activeJobsCount > 0 ? (
                      <button
                        type="button"
                        className="primary-button"
                        disabled={
                          hub.batchStarting ||
                          (batchUpdatableIds.length === 0 && activeJobsCount > 0)
                        }
                        onClick={() => void startRuntimeHubBatchUpdate(batchUpdatableIds)}
                      >
                        {hub.batchStarting || activeJobsCount > 0 ? (
                          <Loader2 size={14} className="spin" aria-hidden="true" />
                        ) : (
                          <ArrowUpCircle size={14} aria-hidden="true" />
                        )}
                        {activeJobsCount > 0 && batchUpdatableIds.length === 0
                          ? `后台更新中 (${activeJobsCount})`
                          : `一键全部更新 (${batchUpdatableIds.length})`}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={hub.checkingUpdates || syncing}
                      onClick={() => void refreshRuntimeHubUpdates({ refresh: true })}
                    >
                      <RefreshCw
                        size={13}
                        className={hub.checkingUpdates ? 'spin' : undefined}
                        aria-hidden="true"
                      />
                      检查更新
                    </button>
                  </div>
                </div>

                {uniqueJobs.length > 0 ? (
                  <div className="runtime-batch-queue" aria-label="后台更新任务">
                    <div className="runtime-batch-queue__head">
                      <strong>后台更新队列</strong>
                      <span className="config-section__hint tabular-nums">
                        {activeJobsCount > 0
                          ? `${activeJobsCount} 个进行中 · 异源包管理器并发，同源自动排队`
                          : `最近 ${uniqueJobs.length} 项已完成`}
                      </span>
                    </div>
                    <ul className="runtime-batch-queue__list">
                      {uniqueJobs.map((job) => (
                        <li key={job.jobId} className="runtime-batch-queue__item">
                          <button
                            type="button"
                            className="runtime-batch-queue__link"
                            onClick={() => setSelectedTarget(job.kind)}
                          >
                            <RuntimeBrandIcon kind={job.kind} size={15} />
                            <span className="runtime-batch-queue__name">
                              {runtimeDisplayName(job.kind)}
                            </span>
                            <span className="runtime-batch-queue__ver tabular-nums">
                              {formatRuntimeVersion(job.previousVersion)}
                              {job.currentVersion
                                ? ` → ${formatRuntimeVersion(job.currentVersion)}`
                                : job.targetVersion
                                  ? ` → v${job.targetVersion.replace(/^v/i, '')}`
                                  : ''}
                            </span>
                            <span className="runtime-batch-queue__strategy">
                              {job.strategyLabel}
                            </span>
                          </button>
                          <StatusBadge
                            tone={
                              job.status === 'succeeded'
                                ? 'complete'
                                : job.status === 'failed'
                                  ? 'blocked'
                                  : 'attention'
                            }
                          >
                            {job.status === 'running' ? (
                              <>
                                <Loader2 size={11} className="spin" aria-hidden="true" /> 正在更新…
                              </>
                            ) : job.status === 'queued' ? (
                              <>
                                <Clock size={11} aria-hidden="true" /> 排队中…
                              </>
                            ) : job.status === 'succeeded' ? (
                              <>
                                <Check size={11} aria-hidden="true" /> 已更新
                              </>
                            ) : (
                              <>
                                <AlertCircle size={11} aria-hidden="true" /> 更新失败
                              </>
                            )}
                          </StatusBadge>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </section>

            <RuntimeUsageDashboard
              kind="all"
              {...(onOpenRole === undefined ? {} : { onOpenRole })}
              onSelectKind={(nextKind) => setSelectedTarget(nextKind)}
            />
          </div>
        ) : selectedGroup !== null && selectedRuntime !== null ? (
          <RuntimeWorkspacePane
            key={selectedGroup.kind}
            runtime={selectedRuntime}
            cachedStatus={runtimeStatuses[selectedRuntime.runtimeId]}
            sameKindRuntimes={selectedVisibleInstallations}
            preferredRuntimeId={selectedGroup.preferred.runtimeId}
            settingPreferred={settingPreferredKinds?.has(selectedGroup.kind) ?? false}
            updateInfo={hub.updatesById[selectedRuntime.runtimeId] ?? null}
            updateInfosById={hub.updatesById}
            configs={configs}
            credentials={credentials}
            roles={roles}
            headingLevel="h2"
            onSelectRuntime={handleSelectRuntimeInBrand}
            {...(onSetPreferredRuntime === undefined ? {} : { onSetPreferredRuntime })}
            onOpenRuntimeDetail={onOpenRuntime}
            {...(onOpenRole === undefined ? {} : { onOpenRole })}
            {...(onOpenRuntimeConfig === undefined ? {} : { onOpenRuntimeConfig })}
            {...(onCreateAgentForRuntime === undefined ? {} : { onCreateAgentForRuntime })}
            {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
            onUpdateCompleted={handleUpdateCompleted}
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
            setSelectedTarget(runtime.kind);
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
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const expandExecutablePath = async (rawPath: string): Promise<string> => {
    const trimmed = rawPath.trim();
    if (!trimmed.startsWith('~')) return trimmed;
    const browse = await chatApi.browseWorkspaceDirectories();
    const homeDirectory = browse.homeDirectory ?? null;
    if (homeDirectory === null) {
      throw new Error(
        '当前未开放主目录快捷展开，请点击「浏览选择…」或输入以 / 开头的绝对路径。'
      );
    }
    return expandHomeInput(trimmed, homeDirectory);
  };

  const browseExecutable = async () => {
    if (browsing || busy) return;
    setBrowsing(true);
    setError(null);
    try {
      const candidate = executablePath.trim();
      const result = await chatApi.pickSystemPath({
        mode: 'file',
        prompt: '选择本机 CLI 可执行文件',
        ...(candidate.startsWith('/') ? { defaultPath: candidate } : {}),
        authorizeWorkspace: false
      });
      if (!result.cancelled && result.path !== null) {
        setExecutablePath(result.path);
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : String(pickError));
    } finally {
      setBrowsing(false);
    }
  };

  const submit = async () => {
    if (busy) return;
    if (executablePath.trim() === '') {
      setError('请填写本机可执行文件的绝对路径。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const resolvedPath = await expandExecutablePath(executablePath.trim());
      const runtime = await chatApi.registerRuntime(resolvedPath, kind);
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
        <div className="field">
          <span>运行时类型</span>
          <StudioSelect
            ariaLabel="运行时类型"
            value={kind}
            disabled={busy}
            searchable
            options={RUNTIME_KINDS.map((entry) => ({
              value: entry.kind,
              label: entry.displayName,
              description: entry.primaryCommand
            }))}
            onChange={(nextKind) => setKind(nextKind)}
          />
        </div>
        <label className="field">
          <span>可执行文件绝对路径</span>
          <div className="path-field-row">
            <input
              value={executablePath}
              onChange={(event) => setExecutablePath(event.target.value)}
              placeholder="/usr/local/bin/opencode 或 ~/bin/opencode"
              spellCheck={false}
              disabled={busy}
              autoFocus
            />
            <button
              type="button"
              className="quiet-button"
              disabled={busy || browsing}
              onClick={() => void browseExecutable()}
            >
              {browsing ? '正在打开…' : '浏览选择…'}
            </button>
          </div>
        </label>
      </div>
    </Dialog>
  );
}
