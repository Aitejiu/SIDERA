import * as React from 'react';
import {
  Activity,
  Coins,
  Database,
  RefreshCw,
  ShieldCheck,
  TrendingUp
} from 'lucide-react';
import { apiFetch, errorMessage } from '../../shared/api';
import { formatTime } from '../../shared/format';
import type { RuntimeUsageAnalyticsResponse } from '../../shared/types';
import { Spinner } from '../../shared/ui';
import { UsageBreakdownTable } from './UsageBreakdownTable';
import { UsageStackedChart } from './UsageStackedChart';
import {
  formatTokenCount,
  formatUsd,
  providerLabel
} from './runtimeHelpers';

export interface UsageTrendViewProps {
  readonly kind?: string;
  readonly machineId?: string | null;
}

const DAY_OPTIONS = [
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' }
] as const;

const SCOPE_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'sidera', label: '仅 SIDERA' },
  { value: 'local', label: '仅本机外部' }
] as const;

export function UsageTrendView(props: UsageTrendViewProps): React.ReactElement {
  const kind = props.kind ?? 'all';
  const [days, setDays] = React.useState<7 | 30 | 90>(7);
  const [scope, setScope] = React.useState<'all' | 'sidera' | 'local'>('all');
  const [provider, setProvider] = React.useState<string | null>(null);
  const [data, setData] = React.useState<RuntimeUsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [chartMode, setChartMode] = React.useState<'tokens' | 'cost'>('tokens');
  const [highlightedModel, setHighlightedModel] = React.useState<string | null>(null);
  const requestIdRef = React.useRef(0);

  const load = React.useCallback(
    async (refresh: boolean): Promise<void> => {
      const requestId = (requestIdRef.current += 1);
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        params.set('kind', kind);
        params.set('days', String(days));
        params.set('scope', scope);
        if (provider) params.set('provider', provider);
        params.set('refresh', refresh ? '1' : '0');
        const usagePath = `${
          props.machineId ? `/api/m/${encodeURIComponent(props.machineId)}` : ''
        }/api/runtimes/usage?${params.toString()}`;
        const response = await apiFetch<RuntimeUsageAnalyticsResponse>(usagePath);
        if (requestIdRef.current !== requestId) return;
        if (response && typeof response === 'object' && response.totals) {
          setData(response);
        } else {
          setData(null);
        }
      } catch (err) {
        if (requestIdRef.current !== requestId) return;
        setError(errorMessage(err));
        setData(null);
      } finally {
        if (requestIdRef.current === requestId) setLoading(false);
      }
    },
    [days, kind, provider, scope, props.machineId]
  );

  React.useEffect(() => {
    void load(false);
  }, [load]);

  const totals = data?.totals;
  const cacheReadTokens = totals?.cacheReadTokens ?? 0;
  const inputTokens = totals?.inputTokens ?? 0;
  const rawCacheHitRate =
    cacheReadTokens > inputTokens
      ? inputTokens + cacheReadTokens > 0
        ? cacheReadTokens / (inputTokens + cacheReadTokens)
        : 0
      : (totals?.cacheHitRate ?? 0);
  const cacheHitPercent = Math.max(0, Math.min(100, rawCacheHitRate * 100));
  const providers = React.useMemo(() => {
    const list =
      Array.isArray(data?.availableProviders) && data.availableProviders.length > 0
        ? data.availableProviders
        : (data?.byProvider ?? []).map((row) => row.key);
    return [...new Set(list)].sort((a, b) => a.localeCompare(b));
  }, [data]);

  return (
    <div className="usage-trend-view" data-testid="usage-trend-view">
      <div className="row between wrap usage-trend-controls">
        <div className="row wrap">
          <div className="segmented" role="group" aria-label="用量统计天数">
            {DAY_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`segment ${days === option.value ? 'active' : ''}`}
                aria-pressed={days === option.value}
                onClick={() => setDays(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label="用量统计口径">
            {SCOPE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`segment ${scope === option.value ? 'active' : ''}`}
                aria-pressed={scope === option.value}
                onClick={() => setScope(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        <div className="row wrap">
          <div className="row wrap usage-provider-pills" role="group" aria-label="供应商筛选">
            <button
              type="button"
              className={`chip chip-button ${provider === null ? 'active' : ''}`}
              aria-pressed={provider === null}
              onClick={() => setProvider(null)}
            >
              全部供应商
            </button>
            {providers.map((key) => (
              <button
                key={key}
                type="button"
                className={`chip chip-button ${provider === key ? 'active' : ''}`}
                aria-pressed={provider === key}
                title={key}
                onClick={() => setProvider(provider === key ? null : key)}
              >
                {providerLabel(key)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn ghost sm"
            disabled={loading}
            onClick={() => void load(true)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      {error ? (
        <div className="compat-banner bad" role="alert">
          {error}
        </div>
      ) : null}
      {loading && !data ? <Spinner label="汇总 Magpie 用量与等价费用…" /> : null}

      <div className="usage-metric-cards" data-testid="usage-metric-cards">
        <div className="usage-metric-card">
          <div className="row between">
            <span className="usage-metric-label">
              <Coins size={14} aria-hidden="true" />
              等价费用
            </span>
            <span className="chip">{data?.scope === 'local' ? '本机外部' : data?.scope === 'sidera' ? 'SIDERA' : '全部'}</span>
          </div>
          <strong className="usage-metric-value">{formatUsd(totals?.costUsd)}</strong>
          <span className="small muted">
            缓存节省 {formatUsd(totals?.cacheSavingsUsd)} · 未计价 {totals?.unpricedRequests ?? 0} 次
          </span>
        </div>
        <div className="usage-metric-card">
          <div className="row between">
            <span className="usage-metric-label">
              <Activity size={14} aria-hidden="true" />
              对话与请求
            </span>
            <span className="chip">{totals?.sessions ?? 0} 会话</span>
          </div>
          <strong className="usage-metric-value">{totals?.requests ?? 0} 次请求</strong>
          <span className="small muted">
            成功 {totals?.completedRequests ?? 0} / 失败 {totals?.failedRequests ?? 0}
          </span>
        </div>
        <div className="usage-metric-card">
          <div className="row between">
            <span className="usage-metric-label">
              <Database size={14} aria-hidden="true" />
              总 Token
            </span>
            <span className="chip">输入+输出</span>
          </div>
          <strong className="usage-metric-value">{formatTokenCount(totals?.totalTokens)}</strong>
          <span className="small muted">
            输入 {formatTokenCount(totals?.inputTokens)} / 输出 {formatTokenCount(totals?.outputTokens)}
          </span>
        </div>
        <div className="usage-metric-card">
          <div className="row between">
            <span className="usage-metric-label">
              <ShieldCheck size={14} aria-hidden="true" />
              缓存命中率
            </span>
            <span className="chip ok">cache read</span>
          </div>
          <strong className="usage-metric-value">
            {cacheHitPercent.toFixed(1)}%
          </strong>
          <span className="small muted">
            缓存读取 {formatTokenCount(totals?.cacheReadTokens)} / 写入{' '}
            {formatTokenCount(totals?.cacheWriteTokens)}
          </span>
        </div>
      </div>

      <div className="card usage-chart-card">
        <div className="row between wrap">
          <div className="card-title">
            <TrendingUp size={15} aria-hidden="true" />
            按日模型堆叠柱状趋势
            {data?.computedAt ? (
              <span className="small muted">· 更新于 {formatTime(data.computedAt)}</span>
            ) : null}
          </div>
          <div className="segmented" role="group" aria-label="趋势图指标切换">
            <button
              type="button"
              className={`segment ${chartMode === 'tokens' ? 'active' : ''}`}
              aria-pressed={chartMode === 'tokens'}
              onClick={() => setChartMode('tokens')}
            >
              Token
            </button>
            <button
              type="button"
              className={`segment ${chartMode === 'cost' ? 'active' : ''}`}
              aria-pressed={chartMode === 'cost'}
              onClick={() => setChartMode('cost')}
            >
              费用 ($)
            </button>
          </div>
        </div>
        <UsageStackedChart
          series={Array.isArray(data?.series) ? data.series : []}
          mode={chartMode}
          highlightedModel={highlightedModel}
          onHighlightModel={setHighlightedModel}
        />
      </div>

      <UsageBreakdownTable data={data} />
    </div>
  );
}
