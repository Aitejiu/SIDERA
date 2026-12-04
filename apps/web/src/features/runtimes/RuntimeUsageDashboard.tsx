import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';

import type {
  RuntimeUsageDailyBucket,
  RuntimeUsageDays,
  RuntimeUsageSummaryWithRoles
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import {
  formatCompactTokens,
  formatRatePercent,
  formatRuntimeVersion
} from './runtimeCatalog.js';

interface RuntimeUsageDashboardProps {
  readonly kind?: string;
  readonly runtimeId?: string;
  readonly preferredRuntimeId?: string;
  readonly onOpenRole?: (roleId: string) => void;
}

type Granularity = 'daily' | 'weekly';
type BreakdownTab = 'roles' | 'models';

interface AggregatedBucket {
  readonly key: string;
  readonly label: string;
  readonly executions: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
}

interface LoadedSummaryState {
  readonly targetKey: string;
  readonly days: RuntimeUsageDays;
  readonly data: RuntimeUsageSummaryWithRoles;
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

function aggregateBuckets(
  daily: readonly RuntimeUsageDailyBucket[],
  granularity: Granularity
): readonly AggregatedBucket[] {
  if (granularity === 'daily') {
    return daily.map((bucket) => ({
      key: bucket.date,
      label: shortDateLabel(bucket.date),
      executions: bucket.executions,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      totalTokens: bucket.totalTokens
    }));
  }

  const byWeek = new Map<
    string,
    {
      executions: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
    }
  >();

  for (const bucket of daily) {
    const week = isoWeekStart(bucket.date);
    const existing = byWeek.get(week);
    if (existing) {
      existing.executions += bucket.executions;
      existing.inputTokens += bucket.inputTokens;
      existing.outputTokens += bucket.outputTokens;
      existing.cacheReadTokens += bucket.cacheReadTokens;
      existing.totalTokens += bucket.totalTokens;
    } else {
      byWeek.set(week, {
        executions: bucket.executions,
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        cacheReadTokens: bucket.cacheReadTokens,
        totalTokens: bucket.totalTokens
      });
    }
  }

  return [...byWeek.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([week, sums]) => ({
      key: week,
      label: `周 ${shortDateLabel(week)}`,
      ...sums
    }));
}

export function RuntimeUsageDashboard({
  kind,
  runtimeId,
  preferredRuntimeId,
  onOpenRole
}: RuntimeUsageDashboardProps) {
  const [days, setDays] = useState<RuntimeUsageDays>(30);
  const [granularity, setGranularity] = useState<Granularity>('daily');
  const [breakdown, setBreakdown] = useState<BreakdownTab>('models');
  const [breakdownTouched, setBreakdownTouched] = useState(false);
  const [rolesExpanded, setRolesExpanded] = useState(true);
  const [loaded, setLoaded] = useState<LoadedSummaryState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshCounter, setRefreshCounter] = useState(0);
  const requestSeq = useRef(0);

  const normalizedKind = kind?.trim() || undefined;
  const targetKey = normalizedKind ? `kind:${normalizedKind}` : `runtime:${runtimeId ?? ''}`;

  useEffect(() => {
    setBreakdownTouched(false);
  }, [targetKey]);

  useEffect(() => {
    if (!normalizedKind && !runtimeId) {
      setLoaded(null);
      setLoading(false);
      return;
    }
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const requestPromise = normalizedKind
      ? chatApi.runtimeKindUsage(normalizedKind, days, controller.signal)
      : chatApi.runtimeUsage(runtimeId!, days, controller.signal);

    void requestPromise
      .then((next) => {
        if (seq !== requestSeq.current || controller.signal.aborted) {
          return;
        }
        if (normalizedKind) {
          if ((next.kind !== undefined && next.kind !== normalizedKind) || next.days !== days) {
            return;
          }
        } else if (next.runtimeId !== runtimeId || next.days !== days) {
          return;
        }
        setLoaded({ targetKey, days, data: next });
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        setLoaded(null);
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      })
      .finally(() => {
        if (seq === requestSeq.current && !controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [days, normalizedKind, refreshCounter, runtimeId, targetKey]);

  const activeSummary =
    loaded !== null && loaded.targetKey === targetKey && loaded.days === days
      ? loaded.data
      : null;

  const effectiveBreakdown: BreakdownTab = useMemo(() => {
    if (breakdownTouched || activeSummary === null) return breakdown;
    if (activeSummary.byModel.length > 0) return 'models';
    if (activeSummary.linkedRoles.length > 0) return 'roles';
    return 'models';
  }, [activeSummary, breakdown, breakdownTouched]);

  const buckets = useMemo(
    () => (activeSummary ? aggregateBuckets(activeSummary.daily, granularity) : []),
    [activeSummary, granularity]
  );

  // Public usage contract: totalTokens = inputTokens + outputTokens (cacheReadTokens is a subset of inputTokens).
  const maxTotalTokens = useMemo(() => {
    let max = 0;
    for (const bucket of buckets) {
      if (bucket.totalTokens > max) max = bucket.totalTokens;
    }
    return max;
  }, [buckets]);

  const nativeUsage = activeSummary?.nativeUsage;
  const nativeTurns = nativeUsage?.turns ?? 0;
  const nativeSessions = nativeUsage?.sessions ?? 0;
  const hasNativeHistory = Boolean(
    nativeUsage?.supported && (nativeUsage.turns > 0 || nativeUsage.totalTokens > 0)
  );

  const hasChartData =
    activeSummary !== null &&
    (activeSummary.totals.totalTokens > 0 ||
      activeSummary.totals.executions > 0 ||
      activeSummary.totals.running > 0 ||
      nativeTurns > 0 ||
      maxTotalTokens > 0);

  const modelTotalTokens = useMemo(() => {
    if (!activeSummary) return 0;
    return activeSummary.byModel.reduce((acc, row) => acc + row.totalTokens, 0);
  }, [activeSummary]);

  const barGap = buckets.length > 60 ? '1px' : buckets.length > 31 ? '2px' : '4px';
  const barsStyle = {
    '--bar-count': String(Math.max(1, buckets.length)),
    '--bar-gap': barGap
  } as CSSProperties;

  const totalActiveTurns =
    activeSummary === null ? 0 : activeSummary.totals.executions + nativeTurns;

  return (
    <section className="editorial-sheet" aria-label="用量分析看板">
      <div className="editorial-sheet__section">
        <div className="usage-header">
          <div>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>真实 Token 用量与执行统计</h2>
            <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--muted)' }}>
              {nativeUsage?.supported
                ? '已汇总本机 CLI 原生会话与工作台智能体记录（自动去重）；不捏造或估算美元账单金额。'
                : '按本机执行事件去重汇总；不捏造或估算美元账单金额。'}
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
              onClick={() => setRefreshCounter((count) => count + 1)}
              disabled={loading}
              aria-label="刷新用量统计"
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} aria-hidden="true" />
              刷新
            </button>
          </div>
        </div>

        {error ? (
          <ErrorNotice
            message={`用量统计读取失败：${error}`}
            onRetry={() => setRefreshCounter((count) => count + 1)}
          />
        ) : activeSummary === null ? (
          <LoadingState label={`正在读取近 ${days} 天真实运行记录…`} />
        ) : (
          <>
            <div className="usage-kpi-grid" aria-label="关键用量指标">
              <div className="usage-kpi">
                <span className="usage-kpi__label">总 Token（输入 + 输出）</span>
                <strong className="usage-kpi__value">
                  {formatCompactTokens(activeSummary.totals.totalTokens)}
                </strong>
                <span className="usage-kpi__sub">
                  输入 {formatCompactTokens(activeSummary.totals.inputTokens)} · 输出{' '}
                  {formatCompactTokens(activeSummary.totals.outputTokens)}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">活跃轮次</span>
                <strong className="usage-kpi__value">
                  {hasNativeHistory
                    ? `${totalActiveTurns.toLocaleString()} 轮`
                    : `${activeSummary.totals.executions.toLocaleString()} 次`}
                </strong>
                <span className="usage-kpi__sub">
                  {hasNativeHistory ? (
                    <>
                      本机 CLI {nativeTurns.toLocaleString()} 轮（{nativeSessions.toLocaleString()}{' '}
                      会话）
                      {activeSummary.totals.executions > 0
                        ? ` · 工作台 ${activeSummary.totals.executions.toLocaleString()} 次`
                        : ''}
                    </>
                  ) : activeSummary.activeExecutions > 0 ? (
                    `运行中 ${activeSummary.activeExecutions}`
                  ) : (
                    `完成 ${activeSummary.totals.succeeded} / 失败 ${activeSummary.totals.failed}`
                  )}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">缓存命中率</span>
                <strong className="usage-kpi__value">
                  {formatRatePercent(activeSummary.totals.cacheHitRate, '— / 未报告')}
                </strong>
                <span className="usage-kpi__sub">
                  缓存读取 {formatCompactTokens(activeSummary.totals.cacheReadTokens)}
                  {activeSummary.totals.cacheWriteTokens > 0
                    ? ` · 写入 ${formatCompactTokens(activeSummary.totals.cacheWriteTokens)}`
                    : ''}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">工作台成功率</span>
                <strong className="usage-kpi__value">
                  {activeSummary.totals.executions === 0
                    ? '—'
                    : formatRatePercent(activeSummary.totals.successRate, '—')}
                </strong>
                <span className="usage-kpi__sub">
                  {activeSummary.totals.executions === 0
                    ? '仅统计工作台任务'
                    : activeSummary.activeExecutions > 0
                      ? `运行中 ${activeSummary.activeExecutions} · 完成 ${activeSummary.totals.succeeded}`
                      : `完成 ${activeSummary.totals.succeeded} / 失败 ${activeSummary.totals.failed}`}
                </span>
              </div>
            </div>

            <div className="usage-chart-wrap">
              {!hasChartData ? (
                <div className="usage-empty" role="status">
                  <strong>近 {days} 天暂无用量记录</strong>
                  该 CLI 品牌在所选窗口内尚无本机历史会话或工作台执行记录；发起对话后将按日汇总 Token 与缓存命中情况。
                </div>
              ) : (
                <>
                  <div className="usage-chart-legend">
                    <span>
                      趋势图（{granularity === 'daily' ? '按日' : '按周'} · {buckets.length} 个区间）
                    </span>
                    <div className="usage-chart-legend__items">
                      <span className="usage-chart-legend__item">
                        <span className="usage-swatch usage-swatch--input" aria-hidden="true" />
                        未缓存输入
                      </span>
                      <span className="usage-chart-legend__item">
                        <span className="usage-swatch usage-swatch--cache" aria-hidden="true" />
                        输入（缓存读取）
                      </span>
                      <span className="usage-chart-legend__item">
                        <span className="usage-swatch usage-swatch--output" aria-hidden="true" />
                        输出
                      </span>
                    </div>
                  </div>
                  <div
                    className="usage-bars"
                    style={barsStyle}
                    role="img"
                    aria-label={`近 ${days} 天 Token 趋势图，共 ${totalActiveTurns} 轮活跃，总计 ${formatCompactTokens(activeSummary.totals.totalTokens)} Token`}
                  >
                    {buckets.map((bucket) => {
                      const total = Math.max(0, bucket.totalTokens);
                      const heightPct =
                        maxTotalTokens > 0 && total > 0 ? (total / maxTotalTokens) * 100 : 0;
                      const cachedInput = Math.min(
                        Math.max(0, bucket.inputTokens),
                        Math.max(0, bucket.cacheReadTokens)
                      );
                      const uncachedInput = Math.max(0, bucket.inputTokens - cachedInput);
                      const output = Math.max(0, bucket.outputTokens);
                      const segmentDenom = uncachedInput + cachedInput + output;
                      const uncachedPct =
                        segmentDenom > 0 ? (uncachedInput / segmentDenom) * 100 : 0;
                      const cachedPct =
                        segmentDenom > 0 ? (cachedInput / segmentDenom) * 100 : 0;
                      const outputPct =
                        segmentDenom > 0 ? (output / segmentDenom) * 100 : 0;
                      const countText =
                        bucket.executions > 0
                          ? `${bucket.executions} 次工作台执行`
                          : total > 0
                            ? '本机 CLI 活跃'
                            : '无活跃';
                      const tooltip = `${bucket.label}：${countText} · 总计 ${bucket.totalTokens.toLocaleString()}（输入 ${bucket.inputTokens.toLocaleString()} [含缓存读 ${bucket.cacheReadTokens.toLocaleString()}] / 输出 ${bucket.outputTokens.toLocaleString()}）`;
                      return (
                        <div className="usage-bar-col" key={bucket.key} title={tooltip}>
                          {heightPct > 0 ? (
                            <div
                              className="usage-bar-stack"
                              data-bucket-date={bucket.key}
                              data-height-pct={heightPct}
                              style={{ height: `${heightPct}%` }}
                            >
                              {uncachedPct > 0 ? (
                                <div
                                  className="usage-bar-seg--input"
                                  data-segment="uncached-input"
                                  style={{ height: `${uncachedPct}%` }}
                                />
                              ) : null}
                              {cachedPct > 0 ? (
                                <div
                                  className="usage-bar-seg--cache"
                                  data-segment="cached-input"
                                  style={{ height: `${cachedPct}%` }}
                                />
                              ) : null}
                              {outputPct > 0 ? (
                                <div
                                  className="usage-bar-seg--output"
                                  data-segment="output"
                                  style={{ height: `${outputPct}%` }}
                                />
                              ) : null}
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

            {effectiveBreakdown === 'roles' ? (
              activeSummary.linkedRoles.length === 0 ? (
                <p className="config-muted-block" role="status">
                  近 {days} 天没有智能体在此运行时品牌产生执行或绑定。
                </p>
              ) : (
                <ul className="usage-breakdown-list">
                  {activeSummary.linkedRoles.map((role) => {
                    const sharePct =
                      role.tokenShare === null ? 0 : Math.max(0, Math.min(100, role.tokenShare * 100));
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
                              <span>{role.executions.toLocaleString()} 次</span>
                              <strong>{formatCompactTokens(role.totalTokens)}</strong>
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
              )
            ) : activeSummary.byModel.length === 0 ? (
              <p className="config-muted-block" role="status">
                近 {days} 天暂无模型维度用量记录。
              </p>
            ) : (
              <ul className="usage-breakdown-list">
                {activeSummary.byModel.map((row) => {
                  const key = `${row.providerId}/${row.modelId}${row.variant ? `:${row.variant}` : ''}`;
                  const ratio = modelTotalTokens > 0 ? row.totalTokens / modelTotalTokens : null;
                  const sharePct = ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
                  const isNativeOnlyModel = row.executions === 0 && row.totalTokens > 0;
                  return (
                    <li key={key}>
                      <div className="usage-row">
                        <div className="usage-row__top">
                          <div className="usage-row__identity">
                            <span className="config-mono" style={{ fontSize: 12, fontWeight: 500 }}>
                              {row.providerId} / {row.modelId}
                              {row.variant ? ` · ${row.variant}` : ''}
                            </span>
                            {isNativeOnlyModel ? (
                              <StatusBadge tone="neutral">本机 CLI</StatusBadge>
                            ) : null}
                          </div>
                          <div className="usage-row__stats">
                            {isNativeOnlyModel ? (
                              <span>本机历史</span>
                            ) : (
                              <span>{row.executions.toLocaleString()} 次</span>
                            )}
                            <strong>{formatCompactTokens(row.totalTokens)}</strong>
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
                <small>{activeSummary.linkedRoles.length} 个</small>
              </span>
              <small>{rolesExpanded ? '收起' : '展开'}</small>
            </button>

            {rolesExpanded ? (
              activeSummary.linkedRoles.length === 0 ? (
                <p className="config-muted-block" style={{ marginTop: 10 }} role="status">
                  尚无智能体绑定到此运行时品牌，或在近 {days} 天内运行过。
                </p>
              ) : (
                <ul className="usage-breakdown-list" style={{ marginTop: 12 }}>
                  {activeSummary.linkedRoles.map((role) => {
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
                            {role.runtimeVersion ? (
                              <span className="usage-row__meta tabular-nums">
                                {formatRuntimeVersion(role.runtimeVersion)}
                                {isNonPreferredVersion ? ' · 非首选' : ''}
                              </span>
                            ) : null}
                            {role.authSource ? (
                              <span className="usage-row__meta">
                                {role.authSource === 'native_current' ? 'CLI 本机登录' : '工作台 API Key'}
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
