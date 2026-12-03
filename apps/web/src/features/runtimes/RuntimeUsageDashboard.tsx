import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';

import type {
  RuntimeUsageDailyBucket,
  RuntimeUsageDays,
  RuntimeUsageSummaryWithRoles
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import { formatCompactTokens, formatRatePercent } from './runtimeCatalog.js';

interface RuntimeUsageDashboardProps {
  readonly runtimeId: string;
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
  runtimeId,
  onOpenRole
}: RuntimeUsageDashboardProps) {
  const [days, setDays] = useState<RuntimeUsageDays>(30);
  const [granularity, setGranularity] = useState<Granularity>('daily');
  const [breakdown, setBreakdown] = useState<BreakdownTab>('roles');
  const [rolesExpanded, setRolesExpanded] = useState(true);
  const [summary, setSummary] = useState<RuntimeUsageSummaryWithRoles | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshCounter, setRefreshCounter] = useState(0);
  const requestSeq = useRef(0);

  useEffect(() => {
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    void chatApi
      .runtimeUsage(runtimeId, days, controller.signal)
      .then((next) => {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        setSummary(next);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        setSummary(null);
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
  }, [days, refreshCounter, runtimeId]);

  const buckets = useMemo(
    () => (summary ? aggregateBuckets(summary.daily, granularity) : []),
    [granularity, summary]
  );

  const maxStackTotal = useMemo(() => {
    let max = 0;
    for (const bucket of buckets) {
      const stack = bucket.inputTokens + bucket.outputTokens + bucket.cacheReadTokens;
      if (stack > max) max = stack;
    }
    return max;
  }, [buckets]);

  const hasChartData =
    summary !== null &&
    (summary.totals.executions > 0 || summary.totals.totalTokens > 0 || maxStackTotal > 0);

  const modelTotalTokens = useMemo(() => {
    if (!summary) return 0;
    return summary.byModel.reduce((acc, row) => acc + row.totalTokens, 0);
  }, [summary]);

  return (
    <section className="editorial-sheet" aria-label="用量分析看板">
      <div className="editorial-sheet__section">
        <div className="usage-header">
          <div>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>真实 Token 用量与执行统计</h2>
            <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--muted)' }}>
              按本机执行事件去重汇总；不捏造或估算美元账单金额。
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
        ) : loading && summary === null ? (
          <p className="config-loading" role="status">
            正在读取近 {days} 天用量统计…
          </p>
        ) : summary !== null ? (
          <>
            <div className="usage-kpi-grid" aria-label="关键用量指标">
              <div className="usage-kpi">
                <span className="usage-kpi__label">总 Token（输入 + 输出）</span>
                <strong className="usage-kpi__value">
                  {formatCompactTokens(summary.totals.totalTokens)}
                </strong>
                <span className="usage-kpi__sub">
                  输入 {formatCompactTokens(summary.totals.inputTokens)} · 输出{' '}
                  {formatCompactTokens(summary.totals.outputTokens)}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">缓存命中率</span>
                <strong className="usage-kpi__value">
                  {formatRatePercent(summary.totals.cacheHitRate, '— / 未报告')}
                </strong>
                <span className="usage-kpi__sub">
                  缓存读取 {formatCompactTokens(summary.totals.cacheReadTokens)}
                  {summary.totals.cacheWriteTokens > 0
                    ? ` · 写入 ${formatCompactTokens(summary.totals.cacheWriteTokens)}`
                    : ''}
                </span>
              </div>

              <div className="usage-kpi">
                <span className="usage-kpi__label">执行次数与成功率</span>
                <strong className="usage-kpi__value">
                  {summary.totals.executions.toLocaleString()} 次
                </strong>
                <span className="usage-kpi__sub">
                  成功率 {formatRatePercent(summary.totals.successRate, '—')}
                  {summary.activeExecutions > 0
                    ? ` · 运行中 ${summary.activeExecutions}`
                    : ` · 完成 ${summary.totals.succeeded} / 失败 ${summary.totals.failed}`}
                </span>
              </div>
            </div>

            <div className="usage-chart-wrap">
              {!hasChartData ? (
                <div className="usage-empty" role="status">
                  <strong>近 {days} 天暂无执行用量</strong>
                  此运行时在所选统计窗口内尚无真实执行记录；发起对话后将按日汇总 Token 与缓存命中情况。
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
                        输入
                      </span>
                      <span className="usage-chart-legend__item">
                        <span className="usage-swatch usage-swatch--output" aria-hidden="true" />
                        输出
                      </span>
                      <span className="usage-chart-legend__item">
                        <span className="usage-swatch usage-swatch--cache" aria-hidden="true" />
                        缓存读取
                      </span>
                    </div>
                  </div>
                  <div
                    className="usage-bars"
                    role="img"
                    aria-label={`近 ${days} 天 Token 趋势图，共 ${summary.totals.executions} 次执行，总计 ${formatCompactTokens(summary.totals.totalTokens)} Token`}
                  >
                    {buckets.map((bucket) => {
                      const stackTotal =
                        bucket.inputTokens + bucket.outputTokens + bucket.cacheReadTokens;
                      const heightPct =
                        maxStackTotal > 0 && stackTotal > 0
                          ? Math.max(4, Math.round((stackTotal / maxStackTotal) * 100))
                          : 0;
                      const inputRatio = stackTotal > 0 ? (bucket.inputTokens / stackTotal) * 100 : 0;
                      const outputRatio = stackTotal > 0 ? (bucket.outputTokens / stackTotal) * 100 : 0;
                      const cacheRatio =
                        stackTotal > 0 ? (bucket.cacheReadTokens / stackTotal) * 100 : 0;
                      const tooltip = `${bucket.label}：${bucket.executions} 次执行 · 总计 ${bucket.totalTokens.toLocaleString()}（输入 ${bucket.inputTokens.toLocaleString()} / 输出 ${bucket.outputTokens.toLocaleString()} / 缓存读 ${bucket.cacheReadTokens.toLocaleString()}）`;
                      return (
                        <div className="usage-bar-col" key={bucket.key} title={tooltip}>
                          {heightPct > 0 ? (
                            <div
                              className="usage-bar-stack"
                              style={{ height: `${heightPct}%` }}
                            >
                              {inputRatio > 0 ? (
                                <div
                                  className="usage-bar-seg--input"
                                  style={{ height: `${inputRatio}%` }}
                                />
                              ) : null}
                              {outputRatio > 0 ? (
                                <div
                                  className="usage-bar-seg--output"
                                  style={{ height: `${outputRatio}%` }}
                                />
                              ) : null}
                              {cacheRatio > 0 ? (
                                <div
                                  className="usage-bar-seg--cache"
                                  style={{ height: `${cacheRatio}%` }}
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
        ) : null}
      </div>

      {summary !== null ? (
        <>
          <div className="editorial-sheet__section">
            <div className="usage-breakdown-head">
              <div>
                <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>用量构成</h3>
              </div>
              <div className="usage-pill-group" role="group" aria-label="用量构成维度">
                <button
                  type="button"
                  aria-pressed={breakdown === 'roles'}
                  onClick={() => setBreakdown('roles')}
                >
                  按智能体
                </button>
                <button
                  type="button"
                  aria-pressed={breakdown === 'models'}
                  onClick={() => setBreakdown('models')}
                >
                  按模型
                </button>
              </div>
            </div>

            {breakdown === 'roles' ? (
              summary.linkedRoles.length === 0 ? (
                <p className="config-muted-block" role="status">
                  近 {days} 天没有智能体在此运行时产生执行或绑定。
                </p>
              ) : (
                <ul className="usage-breakdown-list">
                  {summary.linkedRoles.map((role) => {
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
            ) : summary.byModel.length === 0 ? (
              <p className="config-muted-block" role="status">
                近 {days} 天暂无模型维度执行记录。
              </p>
            ) : (
              <ul className="usage-breakdown-list">
                {summary.byModel.map((row) => {
                  const key = `${row.providerId}/${row.modelId}${row.variant ? `:${row.variant}` : ''}`;
                  const ratio = modelTotalTokens > 0 ? row.totalTokens / modelTotalTokens : null;
                  const sharePct = ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
                  return (
                    <li key={key}>
                      <div className="usage-row">
                        <div className="usage-row__top">
                          <div className="usage-row__identity">
                            <span className="config-mono" style={{ fontSize: 12, fontWeight: 500 }}>
                              {row.providerId} / {row.modelId}
                              {row.variant ? ` · ${row.variant}` : ''}
                            </span>
                          </div>
                          <div className="usage-row__stats">
                            <span>{row.executions.toLocaleString()} 次</span>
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
                <small>{summary.linkedRoles.length} 个</small>
              </span>
              <small>{rolesExpanded ? '收起' : '展开'}</small>
            </button>

            {rolesExpanded ? (
              summary.linkedRoles.length === 0 ? (
                <p className="config-muted-block" style={{ marginTop: 10 }} role="status">
                  尚无智能体绑定到此运行时，或在近 {days} 天内运行过。
                </p>
              ) : (
                <ul className="usage-breakdown-list" style={{ marginTop: 12 }}>
                  {summary.linkedRoles.map((role) => (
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
                  ))}
                </ul>
              )
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
