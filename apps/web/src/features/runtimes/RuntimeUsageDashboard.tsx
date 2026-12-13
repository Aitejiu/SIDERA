import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';

import type {
  RuntimeAnalyticsScope,
  RuntimeAnalyticsSeriesBucket,
  RuntimeAnalyticsSummary,
  RuntimeUsageDays
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { RuntimeBrandIcon } from './RuntimeBrandIcon.js';
import {
  MODEL_CHART_OTHER_COLOR,
  MODEL_CHART_PALETTE,
  buildModelColorMap,
  formatCompactTokens,
  formatRatePercent,
  formatRuntimeVersion,
  formatUsdCost,
  runtimeDisplayName
} from './runtimeCatalog.js';
import {
  getCachedRuntimeAnalytics,
  getRuntimeHubSnapshot,
  setCachedRuntimeAnalytics,
  subscribeRuntimeHub
} from './runtimeHubStore.js';

interface RuntimeUsageDashboardProps {
  readonly kind: string;
  readonly preferredRuntimeId?: string;
  readonly onOpenRole?: (roleId: string) => void;
  readonly onSelectKind?: (kind: string) => void;
}

type Granularity = 'daily' | 'weekly';
type ChartMetric = 'tokens' | 'cost';
type BreakdownTab = 'models' | 'providers' | 'runtimes' | 'roles';

const OTHER_MODEL_KEY = '__other__';
const OTHER_MODEL_LABEL = '其他模型';

interface AggregatedModelSlice {
  readonly modelKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

interface AggregatedBucket {
  readonly key: string;
  readonly label: string;
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly byModel: readonly AggregatedModelSlice[];
}

interface ChartLegendItem {
  readonly modelKey: string;
  readonly label: string;
  readonly providerId: string;
  readonly color: string;
  readonly totalTokens: number;
  readonly costUsd: number;
}

interface StackedBarSegment {
  readonly modelKey: string;
  readonly label: string;
  readonly color: string;
  readonly value: number;
  readonly pct: number;
  readonly tokens: number;
  readonly costUsd: number;
  readonly requests: number;
}

interface LoadedAnalyticsState {
  readonly cacheKey: string;
  readonly data: RuntimeAnalyticsSummary;
}

function buildAnalyticsCacheKey(
  kind: string,
  days: RuntimeUsageDays,
  scope: RuntimeAnalyticsScope,
  provider: string | null
): string {
  return `${kind}|${days}|${scope}|${provider ?? ''}`;
}

function isoWeekStart(dateStr: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!parts) return dateStr;
  const dt = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
  if (Number.isNaN(dt.getTime())) return dateStr;
  const day = dt.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt.toISOString().slice(0, 10);
}

function shortDateLabel(dateStr: string): string {
  return dateStr.length >= 10 ? dateStr.slice(5, 10) : dateStr;
}

function aggregateSeries(
  series: readonly RuntimeAnalyticsSeriesBucket[],
  granularity: Granularity
): readonly AggregatedBucket[] {
  if (granularity === 'daily') {
    return series.map((bucket) => ({
      key: bucket.date,
      label: shortDateLabel(bucket.date),
      sessions: bucket.sessions,
      requests: bucket.requests,
      inputTokens: bucket.inputTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      outputTokens: bucket.outputTokens,
      totalTokens: bucket.totalTokens,
      costUsd: bucket.costUsd,
      byModel: bucket.byModel
    }));
  }

  const byWeek = new Map<
    string,
    {
      sessions: number;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      byModel: Map<
        string,
        {
          modelKey: string;
          providerId: string;
          modelId: string;
          requests: number;
          totalTokens: number;
          costUsd: number;
        }
      >;
    }
  >();

  for (const bucket of series) {
    const week = isoWeekStart(bucket.date);
    let acc = byWeek.get(week);
    if (!acc) {
      acc = {
        sessions: 0,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        byModel: new Map()
      };
      byWeek.set(week, acc);
    }
    acc.sessions += bucket.sessions;
    acc.requests += bucket.requests;
    acc.inputTokens += bucket.inputTokens;
    acc.cacheReadTokens += bucket.cacheReadTokens;
    acc.cacheWriteTokens += bucket.cacheWriteTokens;
    acc.outputTokens += bucket.outputTokens;
    acc.totalTokens += bucket.totalTokens;
    acc.costUsd += bucket.costUsd;

    for (const slice of bucket.byModel) {
      const existing = acc.byModel.get(slice.modelKey);
      if (existing) {
        existing.requests += slice.requests;
        existing.totalTokens += slice.totalTokens;
        existing.costUsd += slice.costUsd;
      } else {
        acc.byModel.set(slice.modelKey, {
          modelKey: slice.modelKey,
          providerId: slice.providerId,
          modelId: slice.modelId,
          requests: slice.requests,
          totalTokens: slice.totalTokens,
          costUsd: slice.costUsd
        });
      }
    }
  }

  return [...byWeek.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([week, sums]) => ({
      key: week,
      label: `周 ${shortDateLabel(week)}`,
      sessions: sums.sessions,
      requests: sums.requests,
      inputTokens: sums.inputTokens,
      cacheReadTokens: sums.cacheReadTokens,
      cacheWriteTokens: sums.cacheWriteTokens,
      outputTokens: sums.outputTokens,
      totalTokens: sums.totalTokens,
      costUsd: sums.costUsd,
      byModel: [...sums.byModel.values()].sort(
        (left, right) => right.totalTokens - left.totalTokens || right.costUsd - left.costUsd
      )
    }));
}

export function RuntimeUsageDashboard({
  kind,
  preferredRuntimeId,
  onOpenRole,
  onSelectKind
}: RuntimeUsageDashboardProps) {
  const hub = useSyncExternalStore(subscribeRuntimeHub, getRuntimeHubSnapshot);
  const [days, setDays] = useState<RuntimeUsageDays>(30);
  const [scope, setScope] = useState<RuntimeAnalyticsScope>('all');
  const [provider, setProvider] = useState<string | null>(null);
  const [granularity, setGranularity] = useState<Granularity>('daily');
  const [chartMetric, setChartMetric] = useState<ChartMetric>('tokens');
  const [breakdown, setBreakdown] = useState<BreakdownTab>('models');
  const [breakdownTouched, setBreakdownTouched] = useState(false);
  const [rolesExpanded, setRolesExpanded] = useState(true);
  const [highlightedModelKey, setHighlightedModelKey] = useState<string | null>(null);
  const [hoveredBucketKey, setHoveredBucketKey] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<LoadedAnalyticsState | null>(() => {
    const initialKey = buildAnalyticsCacheKey(kind, 30, 'all', null);
    const cached = getCachedRuntimeAnalytics(initialKey);
    return cached ? { cacheKey: initialKey, data: cached } : null;
  });
  const [loading, setLoading] = useState(() => loaded === null);
  const [error, setError] = useState<string | null>(null);
  const [manualRefreshSeq, setManualRefreshSeq] = useState(0);
  const requestSeq = useRef(0);
  const prevManualRefreshSeq = useRef(0);

  const isOverview = kind === 'all';

  useEffect(() => {
    setProvider(null);
    setBreakdownTouched(false);
    setHighlightedModelKey(null);
    setHoveredBucketKey(null);
  }, [kind]);

  const cacheKey = buildAnalyticsCacheKey(kind, days, scope, provider);

  useEffect(() => {
    const forceRefresh = manualRefreshSeq !== prevManualRefreshSeq.current;
    prevManualRefreshSeq.current = manualRefreshSeq;

    const seq = ++requestSeq.current;
    const controller = new AbortController();

    const cached = forceRefresh ? undefined : getCachedRuntimeAnalytics(cacheKey);
    if (cached !== undefined) {
      setLoaded({ cacheKey, data: cached });
      setError(null);
      setLoading(false);
    } else {
      setLoading(true);
      setError(null);
    }

    void chatApi
      .getRuntimeAnalytics(
        {
          days,
          scope,
          kind,
          ...(provider !== null ? { provider } : {}),
          refresh: forceRefresh
        },
        controller.signal
      )
      .then((next) => {
        if (seq !== requestSeq.current || controller.signal.aborted) {
          return;
        }
        setCachedRuntimeAnalytics(cacheKey, next);
        setLoaded({ cacheKey, data: next });
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        if (cached === undefined) {
          setLoaded(null);
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      })
      .finally(() => {
        if (seq === requestSeq.current && !controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [cacheKey, days, hub.analyticsVersion, kind, manualRefreshSeq, provider, scope]);

  const activeSummary = loaded !== null && loaded.cacheKey === cacheKey ? loaded.data : null;

  const effectiveBreakdown: BreakdownTab = useMemo(() => {
    if (breakdownTouched && (isOverview || breakdown !== 'runtimes')) {
      return breakdown;
    }
    if (activeSummary === null) return 'models';
    if (activeSummary.byModel.length > 0) return 'models';
    if (isOverview && activeSummary.byRuntimeKind.length > 0) return 'runtimes';
    if (activeSummary.byRole.length > 0) return 'roles';
    return 'models';
  }, [activeSummary, breakdown, breakdownTouched, isOverview]);

  const buckets = useMemo(
    () => (activeSummary ? aggregateSeries(activeSummary.series, granularity) : []),
    [activeSummary, granularity]
  );

  // Order models by current chart metric so Top 7 colored models always reflect the dominant series.
  const orderedModelRows = useMemo(() => {
    if (!activeSummary) return [];
    return [...activeSummary.byModel].sort((left, right) => {
      if (chartMetric === 'cost') {
        return right.costUsd - left.costUsd || right.totalTokens - left.totalTokens;
      }
      return right.totalTokens - left.totalTokens || right.costUsd - left.costUsd;
    });
  }, [activeSummary, chartMetric]);

  const topLimit = MODEL_CHART_PALETTE.length;

  const topModelKeySet = useMemo(
    () => new Set(orderedModelRows.slice(0, topLimit).map((row) => row.modelKey)),
    [orderedModelRows, topLimit]
  );

  const modelColorMap = useMemo(
    () => buildModelColorMap(orderedModelRows.map((row) => row.modelKey)),
    [orderedModelRows]
  );

  const legendItems = useMemo<readonly ChartLegendItem[]>(() => {
    if (orderedModelRows.length === 0) return [];
    const items: ChartLegendItem[] = orderedModelRows.slice(0, topLimit).map((row) => ({
      modelKey: row.modelKey,
      label: row.modelId,
      providerId: row.providerId,
      color: modelColorMap.get(row.modelKey) ?? MODEL_CHART_OTHER_COLOR,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd
    }));
    if (orderedModelRows.length > topLimit) {
      let otherTokens = 0;
      let otherCost = 0;
      for (const row of orderedModelRows.slice(topLimit)) {
        otherTokens += row.totalTokens;
        otherCost += row.costUsd;
      }
      items.push({
        modelKey: OTHER_MODEL_KEY,
        label: OTHER_MODEL_LABEL,
        providerId: '',
        color: MODEL_CHART_OTHER_COLOR,
        totalTokens: otherTokens,
        costUsd: otherCost
      });
    }
    return items;
  }, [modelColorMap, orderedModelRows, topLimit]);

  const bucketValue = (bucket: AggregatedBucket): number =>
    chartMetric === 'cost' ? bucket.costUsd : bucket.totalTokens;

  const maxBucketValue = useMemo(() => {
    let max = 0;
    for (const bucket of buckets) {
      const value = bucketValue(bucket);
      if (value > max) max = value;
    }
    return max;
  }, [buckets, chartMetric]);

  const hasChartData =
    activeSummary !== null &&
    (activeSummary.totals.totalTokens > 0 ||
      activeSummary.totals.requests > 0 ||
      activeSummary.totals.running > 0 ||
      activeSummary.totals.costUsd > 0 ||
      maxBucketValue > 0);

  const buildSegmentsForBucket = (bucket: AggregatedBucket): readonly StackedBarSegment[] => {
    const grouped = new Map<
      string,
      {
        modelKey: string;
        label: string;
        color: string;
        value: number;
        tokens: number;
        costUsd: number;
        requests: number;
      }
    >();

    for (const slice of bucket.byModel) {
      const val = chartMetric === 'cost' ? slice.costUsd : slice.totalTokens;
      if (val <= 0) continue;
      const isTop = topModelKeySet.has(slice.modelKey);
      const segKey = isTop ? slice.modelKey : OTHER_MODEL_KEY;
      const segLabel = isTop ? slice.modelId : OTHER_MODEL_LABEL;
      const segColor = isTop
        ? (modelColorMap.get(slice.modelKey) ?? MODEL_CHART_OTHER_COLOR)
        : MODEL_CHART_OTHER_COLOR;
      const existing = grouped.get(segKey);
      if (existing) {
        existing.value += val;
        existing.tokens += slice.totalTokens;
        existing.costUsd += slice.costUsd;
        existing.requests += slice.requests;
      } else {
        grouped.set(segKey, {
          modelKey: segKey,
          label: segLabel,
          color: segColor,
          value: val,
          tokens: slice.totalTokens,
          costUsd: slice.costUsd,
          requests: slice.requests
        });
      }
    }

    const totalSegValue = [...grouped.values()].reduce((acc, item) => acc + item.value, 0);
    if (totalSegValue <= 0) return [];

    // Order segments consistently with legend order so bars stack predictably across days.
    const legendIndex = new Map(legendItems.map((item, idx) => [item.modelKey, idx] as const));
    return [...grouped.values()]
      .sort(
        (left, right) =>
          (legendIndex.get(left.modelKey) ?? 999) - (legendIndex.get(right.modelKey) ?? 999)
      )
      .map((item) => ({
        ...item,
        pct: (item.value / totalSegValue) * 100
      }));
  };

  const hoveredBucket = useMemo(() => {
    if (hoveredBucketKey === null) return null;
    return buckets.find((b) => b.key === hoveredBucketKey) ?? null;
  }, [buckets, hoveredBucketKey]);

  const modelTotalTokens = useMemo(
    () => (activeSummary ? activeSummary.byModel.reduce((acc, row) => acc + row.totalTokens, 0) : 0),
    [activeSummary]
  );

  const providerTotalTokens = useMemo(
    () =>
      activeSummary ? activeSummary.byProvider.reduce((acc, row) => acc + row.totalTokens, 0) : 0,
    [activeSummary]
  );

  const kindTotalTokens = useMemo(
    () =>
      activeSummary
        ? activeSummary.byRuntimeKind.reduce((acc, row) => acc + row.totalTokens, 0)
        : 0,
    [activeSummary]
  );

  const barGap = buckets.length > 60 ? '1px' : buckets.length > 31 ? '2px' : '4px';
  const barsStyle = {
    '--bar-count': String(Math.max(1, buckets.length)),
    '--bar-gap': barGap
  } as CSSProperties;

  const isBackgroundSyncing = activeSummary !== null && (loading || activeSummary.refreshing);

  return (
    <section className="editorial-sheet" aria-label="用量分析看板">
      <div className="editorial-sheet__section">
        <div className="usage-header">
          <div>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>
              {isOverview ? '全机跨运行时用量与费用分析' : '真实用量与等价费用统计'}
            </h2>
            <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--muted)' }}>
              SIDERA 工作台与本机外部 CLI 自动去重同口径汇总；按模型 CostSplit 缓存折扣核算等价 API 费用，未定价模型诚实标记。
              {isBackgroundSyncing ? ' · 正在后台同步最新用量…' : ''}
            </p>
          </div>
          <div className="usage-header__controls">
            <div className="usage-pill-group" role="group" aria-label="统计周期">
              {([7, 30, 90] as const).map((windowDays) => (
                <button
                  key={windowDays}
                  type="button"
                  aria-pressed={days === windowDays}
                  onClick={() => setDays(windowDays)}
                >
                  {windowDays}天
                </button>
              ))}
            </div>
            <div className="usage-pill-group" role="group" aria-label="聚合粒度">
              <button
                type="button"
                aria-pressed={granularity === 'daily'}
                onClick={() => setGranularity('daily')}
              >
                按日
              </button>
              <button
                type="button"
                aria-pressed={granularity === 'weekly'}
                onClick={() => setGranularity('weekly')}
              >
                按周
              </button>
            </div>
            <button
              type="button"
              className="quiet-button"
              onClick={() => setManualRefreshSeq((count) => count + 1)}
              disabled={loading}
              aria-label="刷新用量统计"
            >
              <RefreshCw
                size={13}
                className={isBackgroundSyncing || loading ? 'spin' : undefined}
                aria-hidden="true"
              />
              刷新
            </button>
          </div>
        </div>

        <div className="usage-filter-bar">
          <div className="usage-pill-group" role="group" aria-label="统计范围">
            <button
              type="button"
              aria-pressed={scope === 'all'}
              onClick={() => setScope('all')}
            >
              全部
              {activeSummary ? (
                <span className="usage-pill-count tabular-nums">
                  {' '}
                  ({activeSummary.scopeTotals.all.requests.toLocaleString()})
                </span>
              ) : null}
            </button>
            <button
              type="button"
              aria-pressed={scope === 'sidera'}
              onClick={() => setScope('sidera')}
            >
              仅 SIDERA
              {activeSummary ? (
                <span className="usage-pill-count tabular-nums">
                  {' '}
                  ({activeSummary.scopeTotals.sidera.requests.toLocaleString()})
                </span>
              ) : null}
            </button>
            <button
              type="button"
              aria-pressed={scope === 'local'}
              onClick={() => setScope('local')}
            >
              仅本机外部
              {activeSummary ? (
                <span className="usage-pill-count tabular-nums">
                  {' '}
                  ({activeSummary.scopeTotals.local.requests.toLocaleString()})
                </span>
              ) : null}
            </button>
          </div>

          {activeSummary && activeSummary.availableProviders.length > 0 ? (
            <div className="usage-provider-pills" role="group" aria-label="供应商筛选">
              <button
                type="button"
                className={`usage-provider-pill${provider === null ? ' is-active' : ''}`}
                aria-pressed={provider === null}
                onClick={() => setProvider(null)}
              >
                全部供应商
              </button>
              {activeSummary.availableProviders.map((opt) => (
                <button
                  key={opt.providerId}
                  type="button"
                  className={`usage-provider-pill${provider === opt.providerId ? ' is-active' : ''}`}
                  aria-pressed={provider === opt.providerId}
                  onClick={() =>
                    setProvider((current) =>
                      current === opt.providerId ? null : opt.providerId
                    )
                  }
                >
                  <span>{opt.providerId}</span>
                  <span className="usage-provider-pill__meta tabular-nums">
                    {formatUsdCost(opt.costUsd)}
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {error ? (
          <ErrorNotice
            message={`用量统计读取失败：${error}`}
            onRetry={() => setManualRefreshSeq((count) => count + 1)}
          />
        ) : activeSummary === null ? (
          <LoadingState label={`正在读取近 ${days} 天真实运行记录…`} />
        ) : (
          <>
            <div className="usage-kpi-grid" aria-label="关键用量指标">
              <div className="usage-kpi">
                <span className="usage-kpi__label">等价费用 ($)</span>
                <strong className="usage-kpi__value">
                  {formatUsdCost(activeSummary.totals.costUsd)}
                </strong>
                <span className="usage-kpi__sub">
                  {activeSummary.totals.cacheSavingsUsd > 0
                    ? `缓存节省 ${formatUsdCost(activeSummary.totals.cacheSavingsUsd)}`
                    : activeSummary.totals.pricedRequests > 0
                      ? `已计价 ${activeSummary.totals.pricedRequests.toLocaleString()} 次`
                      : '暂未计价'}
                  {activeSummary.totals.unpricedRequests > 0
                    ? ` · ${activeSummary.totals.unpricedRequests.toLocaleString()} 次未定价`
                    : ''}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">对话与请求</span>
                <strong className="usage-kpi__value">
                  {activeSummary.totals.sessions.toLocaleString()} 会话 ·{' '}
                  {activeSummary.totals.requests.toLocaleString()} 次
                </strong>
                <span className="usage-kpi__sub">
                  {scope === 'all' ? (
                    <>
                      SIDERA {activeSummary.scopeTotals.sidera.sessions.toLocaleString()} 会话 /{' '}
                      {activeSummary.scopeTotals.sidera.requests.toLocaleString()} 次 · 本机外部{' '}
                      {activeSummary.scopeTotals.local.sessions.toLocaleString()} /{' '}
                      {activeSummary.scopeTotals.local.requests.toLocaleString()}
                    </>
                  ) : scope === 'sidera' ? (
                    activeSummary.totals.running > 0 ? (
                      `运行中 ${activeSummary.totals.running} · 完成 ${activeSummary.totals.succeeded} / 失败 ${activeSummary.totals.failed}`
                    ) : (
                      `完成 ${activeSummary.totals.succeeded} / 失败 ${activeSummary.totals.failed}`
                    )
                  ) : (
                    '仅本机外部 CLI 原生会话（不含 SIDERA）'
                  )}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">总 Token</span>
                <strong className="usage-kpi__value">
                  {formatCompactTokens(activeSummary.totals.totalTokens)}
                </strong>
                <span className="usage-kpi__sub">
                  输入 {formatCompactTokens(activeSummary.totals.inputTokens)} · 输出{' '}
                  {formatCompactTokens(activeSummary.totals.outputTokens)}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">缓存命中率</span>
                <strong
                  className={`usage-kpi__value${
                    activeSummary.totals.cacheHitRate === null ? ' usage-kpi__value--empty' : ''
                  }`}
                >
                  {formatRatePercent(activeSummary.totals.cacheHitRate, '— / 未报告')}
                </strong>
                <span className="usage-kpi__sub">
                  缓存读取 {formatCompactTokens(activeSummary.totals.cacheReadTokens)}
                  {activeSummary.totals.cacheWriteTokens > 0
                    ? ` · 写入 ${formatCompactTokens(activeSummary.totals.cacheWriteTokens)}`
                    : ''}
                  {activeSummary.totals.cacheSavingsUsd > 0
                    ? ` · 省 ${formatUsdCost(activeSummary.totals.cacheSavingsUsd)}`
                    : ''}
                </span>
              </div>
            </div>

            <div className="usage-chart-wrap">
              {!hasChartData ? (
                <div className="usage-empty" role="status">
                  <strong>近 {days} 天暂无用量记录</strong>
                  {isOverview
                    ? '当前筛选条件下暂无已记录的运行时会话或执行；调整统计范围、供应商或发起对话后将自动按模型分色汇总。'
                    : '该运行时在当前筛选条件下尚无会话或执行记录；发起对话后将按模型分色汇总 Token 与等价费用。'}
                </div>
              ) : (
                <>
                  <div className="usage-chart-header">
                    <span className="usage-chart-header__title">
                      按模型分色趋势图（{granularity === 'daily' ? '按日' : '按周'} · {buckets.length} 个区间）
                    </span>
                    <div className="usage-pill-group" role="group" aria-label="趋势指标">
                      <button
                        type="button"
                        aria-pressed={chartMetric === 'tokens'}
                        onClick={() => setChartMetric('tokens')}
                      >
                        Token
                      </button>
                      <button
                        type="button"
                        aria-pressed={chartMetric === 'cost'}
                        onClick={() => setChartMetric('cost')}
                      >
                        费用 ($)
                      </button>
                    </div>
                  </div>

                  {legendItems.length > 0 ? (
                    <div className="usage-model-legend" role="list" aria-label="模型图例">
                      {legendItems.map((item) => {
                        const isHighlighted = highlightedModelKey === item.modelKey;
                        const isDimmed =
                          highlightedModelKey !== null && highlightedModelKey !== item.modelKey;
                        return (
                          <button
                            key={item.modelKey}
                            type="button"
                            role="listitem"
                            className={`usage-model-legend__chip${isHighlighted ? ' is-active' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                            aria-pressed={isHighlighted}
                            onClick={() =>
                              setHighlightedModelKey((current) =>
                                current === item.modelKey ? null : item.modelKey
                              )
                            }
                            title={`${item.providerId ? `${item.providerId} / ` : ''}${item.label} · ${formatCompactTokens(item.totalTokens)} Token · ${formatUsdCost(item.costUsd)}`}
                          >
                            <span
                              className="usage-swatch"
                              style={{ backgroundColor: item.color }}
                              aria-hidden="true"
                            />
                            <span className="usage-model-legend__label">{item.label}</span>
                            <span className="usage-model-legend__val tabular-nums">
                              {chartMetric === 'cost'
                                ? formatUsdCost(item.costUsd)
                                : formatCompactTokens(item.totalTokens)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  <div
                    className="usage-bars"
                    style={barsStyle}
                    role="img"
                    aria-label={`近 ${days} 天按模型堆叠趋势图，共 ${activeSummary.totals.sessions} 会话 ${activeSummary.totals.requests} 次请求，总计 ${formatCompactTokens(activeSummary.totals.totalTokens)} Token，等价费用 ${formatUsdCost(activeSummary.totals.costUsd)}`}
                  >
                    {buckets.map((bucket) => {
                      const val = bucketValue(bucket);
                      const heightPct =
                        maxBucketValue > 0 && val > 0 ? (val / maxBucketValue) * 100 : 0;
                      const segments = heightPct > 0 ? buildSegmentsForBucket(bucket) : [];
                      const isHovered = hoveredBucketKey === bucket.key;
                      const tooltip = `${bucket.label}：${bucket.sessions} 会话 · ${bucket.requests} 次请求 · ${bucket.totalTokens.toLocaleString()} Token · ${formatUsdCost(bucket.costUsd)}`;
                      return (
                        <div
                          className={`usage-bar-col usage-bar-col--interactive${isHovered ? ' is-hovered' : ''}`}
                          key={bucket.key}
                          title={tooltip}
                          tabIndex={heightPct > 0 ? 0 : -1}
                          onMouseEnter={() => setHoveredBucketKey(bucket.key)}
                          onFocus={() => setHoveredBucketKey(bucket.key)}
                          onClick={() =>
                            setHoveredBucketKey((current) =>
                              current === bucket.key ? null : bucket.key
                            )
                          }
                        >
                          {heightPct > 0 ? (
                            <div
                              className="usage-bar-stack"
                              data-bucket-date={bucket.key}
                              data-height-pct={heightPct}
                              style={{ height: `${heightPct}%` }}
                            >
                              {segments.map((seg) => {
                                const segDimmed =
                                  highlightedModelKey !== null &&
                                  highlightedModelKey !== seg.modelKey;
                                return (
                                  <div
                                    key={seg.modelKey}
                                    className={`usage-bar-seg${segDimmed ? ' is-dimmed' : ''}`}
                                    data-model-key={seg.modelKey}
                                    style={{
                                      height: `${seg.pct}%`,
                                      backgroundColor: seg.color
                                    }}
                                  />
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>

                  {buckets.length > 0 ? (
                    <div className="usage-bar-axis">
                      <span>{buckets[0]!.label}</span>
                      {buckets.length > 2 ? (
                        <span>{buckets[Math.floor(buckets.length / 2)]!.label}</span>
                      ) : null}
                      {buckets.length > 1 ? (
                        <span>{buckets[buckets.length - 1]!.label}</span>
                      ) : null}
                    </div>
                  ) : null}

                  {hoveredBucket && (hoveredBucket.requests > 0 || hoveredBucket.totalTokens > 0) ? (
                    <div className="usage-chart-detail" aria-label="区间用量明细">
                      <div className="usage-chart-detail__head">
                        <strong className="tabular-nums">{hoveredBucket.key}</strong>
                        <span className="tabular-nums">
                          {hoveredBucket.sessions.toLocaleString()} 会话 ·{' '}
                          {hoveredBucket.requests.toLocaleString()} 次请求 ·{' '}
                          {formatCompactTokens(hoveredBucket.totalTokens)} Token ·{' '}
                          {formatUsdCost(hoveredBucket.costUsd)}
                        </span>
                      </div>
                      {hoveredBucket.byModel.length > 0 ? (
                        <ul className="usage-chart-detail__models">
                          {hoveredBucket.byModel.slice(0, 6).map((slice) => {
                            const swatchColor = topModelKeySet.has(slice.modelKey)
                              ? (modelColorMap.get(slice.modelKey) ?? MODEL_CHART_OTHER_COLOR)
                              : MODEL_CHART_OTHER_COLOR;
                            return (
                              <li key={slice.modelKey}>
                                <span className="usage-chart-detail__model-name">
                                  <span
                                    className="usage-swatch"
                                    style={{ backgroundColor: swatchColor }}
                                    aria-hidden="true"
                                  />
                                  <span className="config-mono">
                                    {slice.providerId} / {slice.modelId}
                                  </span>
                                </span>
                                <span className="tabular-nums">
                                  {slice.requests.toLocaleString()} 次 ·{' '}
                                  {formatCompactTokens(slice.totalTokens)} ·{' '}
                                  {formatUsdCost(slice.costUsd)}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </>
        )}
      </div>

      {activeSummary !== null ? (
        <>
          <div className="editorial-sheet__section">
            <div className="usage-breakdown-head">
              <div>
                <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>用量构成</h3>
              </div>
              <div className="usage-pill-group" role="group" aria-label="用量构成维度">
                <button
                  type="button"
                  aria-pressed={effectiveBreakdown === 'models'}
                  onClick={() => {
                    setBreakdownTouched(true);
                    setBreakdown('models');
                  }}
                >
                  按模型
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveBreakdown === 'providers'}
                  onClick={() => {
                    setBreakdownTouched(true);
                    setBreakdown('providers');
                  }}
                >
                  按供应商
                </button>
                {isOverview ? (
                  <button
                    type="button"
                    aria-pressed={effectiveBreakdown === 'runtimes'}
                    onClick={() => {
                      setBreakdownTouched(true);
                      setBreakdown('runtimes');
                    }}
                  >
                    按运行时
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-pressed={effectiveBreakdown === 'roles'}
                  onClick={() => {
                    setBreakdownTouched(true);
                    setBreakdown('roles');
                  }}
                >
                  按智能体
                </button>
              </div>
            </div>

            {effectiveBreakdown === 'models' ? (
              activeSummary.byModel.length === 0 ? (
                <p className="config-muted-block" role="status">
                  近 {days} 天暂无模型维度用量记录。
                </p>
              ) : (
                <ul className="usage-breakdown-list">
                  {activeSummary.byModel.map((row) => {
                    const ratio =
                      modelTotalTokens > 0 ? row.totalTokens / modelTotalTokens : null;
                    const sharePct =
                      ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
                    const swatchColor = topModelKeySet.has(row.modelKey)
                      ? (modelColorMap.get(row.modelKey) ?? MODEL_CHART_OTHER_COLOR)
                      : MODEL_CHART_OTHER_COLOR;
                    return (
                      <li key={row.modelKey}>
                        <div className="usage-row">
                          <div className="usage-row__top">
                            <div className="usage-row__identity">
                              <span
                                className="usage-swatch usage-row__swatch"
                                style={{ backgroundColor: swatchColor }}
                                aria-hidden="true"
                              />
                              <span
                                className="config-mono"
                                style={{ fontSize: 12, fontWeight: 500 }}
                              >
                                {row.providerId} / {row.modelId}
                              </span>
                              {!row.priced ? (
                                <StatusBadge tone="neutral">未定价</StatusBadge>
                              ) : null}
                              {isOverview && row.runtimeKinds.length > 0 ? (
                                <span className="usage-row__meta">
                                  {row.runtimeKinds.map((rk) => runtimeDisplayName(rk)).join(' · ')}
                                </span>
                              ) : null}
                            </div>
                            <div className="usage-row__stats">
                              <span>{row.sessions.toLocaleString()} 会话</span>
                              <span>{row.requests.toLocaleString()} 次</span>
                              <strong>{formatCompactTokens(row.totalTokens)}</strong>
                              <strong className="usage-row__cost">
                                {row.priced ? formatUsdCost(row.costUsd) : '—'}
                              </strong>
                              <span>{formatRatePercent(ratio, '—')}</span>
                            </div>
                          </div>
                          <div className="usage-share-track" aria-hidden="true">
                            <div
                              className="usage-share-fill"
                              style={{ width: `${sharePct}%`, backgroundColor: swatchColor }}
                            />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : effectiveBreakdown === 'providers' ? (
              activeSummary.byProvider.length === 0 ? (
                <p className="config-muted-block" role="status">
                  近 {days} 天暂无供应商维度用量记录。
                </p>
              ) : (
                <ul className="usage-breakdown-list">
                  {activeSummary.byProvider.map((row) => {
                    const ratio =
                      providerTotalTokens > 0 ? row.totalTokens / providerTotalTokens : null;
                    const sharePct =
                      ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
                    return (
                      <li key={row.providerId}>
                        <div className="usage-row">
                          <div className="usage-row__top">
                            <div className="usage-row__identity">
                              <button
                                type="button"
                                className="usage-row__link config-mono"
                                onClick={() =>
                                  setProvider((current) =>
                                    current === row.providerId ? null : row.providerId
                                  )
                                }
                              >
                                {row.providerId}
                              </button>
                            </div>
                            <div className="usage-row__stats">
                              <span>{row.sessions.toLocaleString()} 会话</span>
                              <span>{row.requests.toLocaleString()} 次</span>
                              <strong>{formatCompactTokens(row.totalTokens)}</strong>
                              <strong className="usage-row__cost">
                                {formatUsdCost(row.costUsd)}
                              </strong>
                              <span>{formatRatePercent(ratio, '—')}</span>
                            </div>
                          </div>
                          <div className="usage-share-track" aria-hidden="true">
                            <div
                              className="usage-share-fill"
                              style={{ width: `${sharePct}%` }}
                            />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : effectiveBreakdown === 'runtimes' ? (
              activeSummary.byRuntimeKind.length === 0 ? (
                <p className="config-muted-block" role="status">
                  近 {days} 天暂无跨运行时品牌用量记录。
                </p>
              ) : (
                <ul className="usage-breakdown-list">
                  {activeSummary.byRuntimeKind.map((row) => {
                    const ratio =
                      kindTotalTokens > 0 ? row.totalTokens / kindTotalTokens : null;
                    const sharePct =
                      ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
                    return (
                      <li key={row.kind}>
                        <div className="usage-row">
                          <div className="usage-row__top">
                            <div className="usage-row__identity">
                              <RuntimeBrandIcon kind={row.kind} size={15} />
                              {onSelectKind ? (
                                <button
                                  type="button"
                                  className="usage-row__link"
                                  onClick={() => onSelectKind(row.kind)}
                                >
                                  {runtimeDisplayName(row.kind)}
                                </button>
                              ) : (
                                <span className="usage-row__link">
                                  {runtimeDisplayName(row.kind)}
                                </span>
                              )}
                            </div>
                            <div className="usage-row__stats">
                              <span>{row.sessions.toLocaleString()} 会话</span>
                              <span>{row.requests.toLocaleString()} 次</span>
                              <strong>{formatCompactTokens(row.totalTokens)}</strong>
                              <strong className="usage-row__cost">
                                {formatUsdCost(row.costUsd)}
                              </strong>
                              <span>{formatRatePercent(ratio, '—')}</span>
                            </div>
                          </div>
                          <div className="usage-share-track" aria-hidden="true">
                            <div
                              className="usage-share-fill"
                              style={{ width: `${sharePct}%` }}
                            />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : activeSummary.byRole.length === 0 ? (
              <p className="config-muted-block" role="status">
                近 {days} 天没有智能体在当前筛选条件下产生执行或绑定。
              </p>
            ) : (
              <ul className="usage-breakdown-list">
                {activeSummary.byRole.map((role) => {
                  const sharePct =
                    role.tokenShare === null
                      ? 0
                      : Math.max(0, Math.min(100, role.tokenShare * 100));
                  return (
                    <li key={role.roleId}>
                      <div className="usage-row">
                        <div className="usage-row__top">
                          <div className="usage-row__identity">
                            {onOpenRole ? (
                              <button
                                type="button"
                                className="usage-row__link"
                                onClick={() => onOpenRole(role.roleId)}
                              >
                                {role.name}
                              </button>
                            ) : (
                              <span className="usage-row__link">{role.name}</span>
                            )}
                            {role.model ? (
                              <span className="usage-row__meta config-mono">
                                {role.model.providerId} / {role.model.modelId}
                              </span>
                            ) : null}
                          </div>
                          <div className="usage-row__stats">
                            <span>{role.requests.toLocaleString()} 次</span>
                            <strong>{formatCompactTokens(role.totalTokens)}</strong>
                            <strong className="usage-row__cost">
                              {formatUsdCost(role.costUsd)}
                            </strong>
                            <span>{formatRatePercent(role.tokenShare, '—')}</span>
                          </div>
                        </div>
                        <div className="usage-share-track" aria-hidden="true">
                          <div
                            className="usage-share-fill"
                            style={{ width: `${sharePct}%` }}
                          />
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="editorial-sheet__section">
            <button
              type="button"
              className="runtime-collapse-toggle"
              aria-expanded={rolesExpanded}
              onClick={() => setRolesExpanded((open) => !open)}
            >
              <span>
                {rolesExpanded ? (
                  <ChevronDown size={15} aria-hidden="true" />
                ) : (
                  <ChevronRight size={15} aria-hidden="true" />
                )}
                关联智能体
                <small>{activeSummary.byRole.length} 个</small>
              </span>
              <small>{rolesExpanded ? '收起' : '展开'}</small>
            </button>

            {rolesExpanded ? (
              activeSummary.byRole.length === 0 ? (
                <p className="config-muted-block" style={{ marginTop: 10 }} role="status">
                  尚无智能体绑定到此运行时范围，或在近 {days} 天内运行过。
                </p>
              ) : (
                <ul className="usage-breakdown-list" style={{ marginTop: 12 }}>
                  {activeSummary.byRole.map((role) => {
                    const isNonPreferredVersion =
                      preferredRuntimeId !== undefined &&
                      role.runtimeId !== undefined &&
                      role.runtimeId !== preferredRuntimeId;
                    return (
                      <li key={role.roleId}>
                        <div className="usage-row__top">
                          <div className="usage-row__identity">
                            {onOpenRole ? (
                              <button
                                type="button"
                                className="usage-row__link"
                                onClick={() => onOpenRole(role.roleId)}
                              >
                                {role.name}
                              </button>
                            ) : (
                              <span className="usage-row__link">{role.name}</span>
                            )}
                            <StatusBadge
                              tone={
                                role.activeExecutions > 0
                                  ? 'complete'
                                  : role.boundToRuntime
                                    ? 'neutral'
                                    : 'attention'
                              }
                            >
                              {role.activeExecutions > 0
                                ? `运行中 · ${role.activeExecutions}`
                                : role.boundToRuntime
                                  ? '空闲'
                                  : '历史执行'}
                            </StatusBadge>
                            {isOverview && role.runtimeKind ? (
                              <span className="usage-row__meta">
                                {runtimeDisplayName(role.runtimeKind)}
                              </span>
                            ) : null}
                            {role.runtimeVersion ? (
                              <span className="usage-row__meta tabular-nums">
                                {formatRuntimeVersion(role.runtimeVersion)}
                                {isNonPreferredVersion ? ' · 非首选' : ''}
                              </span>
                            ) : null}
                            {role.authSource ? (
                              <span className="usage-row__meta">
                                {role.authSource === 'native_current'
                                  ? 'CLI 本机登录'
                                  : '工作台 API Key'}
                              </span>
                            ) : null}
                          </div>
                          <div className="usage-row__stats">
                            {role.model ? (
                              <span className="usage-row__meta config-mono">
                                {role.model.modelId}
                              </span>
                            ) : null}
                            <span>{formatCompactTokens(role.totalTokens)} Token</span>
                            <strong className="usage-row__cost">
                              {formatUsdCost(role.costUsd)}
                            </strong>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
