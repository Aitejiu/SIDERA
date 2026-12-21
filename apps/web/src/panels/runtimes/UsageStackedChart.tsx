import * as React from 'react';
import type { RuntimeUsageSeriesPoint } from '../../shared/types';
import { formatTokenCount, formatUsd, modelColor } from './runtimeHelpers';

export interface UsageStackedChartProps {
  readonly series: readonly RuntimeUsageSeriesPoint[];
  readonly mode: 'tokens' | 'cost';
  readonly highlightedModel: string | null;
  readonly onHighlightModel: (model: string | null) => void;
}

function seriesModels(series: readonly RuntimeUsageSeriesPoint[]): readonly string[] {
  const totals = new Map<string, number>();
  for (const point of series) {
    for (const [model, bucket] of Object.entries(point.byModel ?? {})) {
      totals.set(model, (totals.get(model) ?? 0) + (bucket.totalTokens ?? 0));
    }
  }
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([model]) => model);
}

export function UsageStackedChart(props: UsageStackedChartProps): React.ReactElement {
  const [hoveredDate, setHoveredDate] = React.useState<string | null>(null);
  const models = React.useMemo(() => seriesModels(props.series), [props.series]);
  const colors = React.useMemo(() => {
    const map = new Map<string, string>();
    models.forEach((model, index) => map.set(model, modelColor(model, index)));
    return map;
  }, [models]);

  const valueOf = React.useCallback(
    (value: { readonly tokens?: number; readonly costUsd?: number }): number =>
      props.mode === 'tokens' ? (value.tokens ?? 0) : (value.costUsd ?? 0),
    [props.mode]
  );
  const maxValue = Math.max(1, ...props.series.map((point) => valueOf(point)));
  const hoveredPoint = hoveredDate
    ? props.series.find((point) => point.date === hoveredDate) ?? null
    : null;

  return (
    <div className="usage-stacked-chart" data-testid="usage-stacked-chart">
      {props.series.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-title">暂无按日用量趋势</div>
        </div>
      ) : (
        <div
          className="usage-chart-plot"
          role="group"
          aria-label="按日分模型堆叠用量柱状图"
        >
          {props.series.map((point) => {
            const totalValue = valueOf(point);
            const heightPercent = totalValue <= 0 ? 0 : Math.max(2, (totalValue / maxValue) * 100);
            const dayModels = Object.entries(point.byModel ?? {}).filter(
              ([, bucket]) => valueOf(bucket) > 0
            );
            return (
              <div className="usage-bar-column" key={point.date}>
                <div className="usage-bar-track">
                  <div
                    className={`usage-bar-stack ${
                      props.highlightedModel ? 'has-highlight' : ''
                    }`}
                    role="img"
                    tabIndex={0}
                    data-testid={`usage-bar-${point.date}`}
                    aria-label={`${point.date} 用量 ${formatTokenCount(point.tokens)} tokens ${formatUsd(point.costUsd)}`}
                    style={{ height: `${heightPercent}%` }}
                    onMouseEnter={() => setHoveredDate(point.date)}
                    onFocus={() => setHoveredDate(point.date)}
                    onClick={() => setHoveredDate(point.date)}
                  >
                    {dayModels.map(([model, bucket]) => {
                      const value = valueOf(bucket);
                      const share = totalValue > 0 ? Math.max(0, (value / totalValue) * 100) : 0;
                      const dimmed =
                        props.highlightedModel !== null && props.highlightedModel !== model;
                      return (
                        <span
                          key={model}
                          className={`usage-bar-segment ${dimmed ? 'dimmed' : ''} ${
                            props.highlightedModel === model ? 'highlighted' : ''
                          }`}
                          data-model={model}
                          style={{
                            height: `${share}%`,
                            background: colors.get(model) ?? '#465bb3'
                          }}
                          title={`${model}: ${
                            props.mode === 'tokens'
                              ? `${formatTokenCount(bucket.totalTokens)} tokens`
                              : formatUsd(bucket.costUsd)
                          }`}
                        />
                      );
                    })}
                  </div>
                </div>
                <span className="usage-bar-date">{point.date.slice(5)}</span>
              </div>
            );
          })}
        </div>
      )}

      {hoveredPoint ? (
        <div className="usage-chart-tooltip" data-testid="usage-chart-tooltip">
          <strong>{hoveredPoint.date}</strong>
          <span className="mono small">
            {formatTokenCount(hoveredPoint.tokens)} tokens · {formatUsd(hoveredPoint.costUsd)}
          </span>
          <div className="usage-tooltip-rows">
            {Object.entries(hoveredPoint.byModel ?? {}).map(([model, bucket]) => (
              <div
                className={`usage-tooltip-row ${
                  props.highlightedModel && props.highlightedModel !== model ? 'dimmed' : ''
                }`}
                key={model}
              >
                <span className="usage-swatch" style={{ background: colors.get(model) }} />
                <span className="mono truncate">{model}</span>
                <span className="small muted">{bucket.requests} 请求</span>
                <span className="small mono">{formatTokenCount(bucket.totalTokens)}</span>
                <span className="small mono">{formatUsd(bucket.costUsd)}</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <span className="small muted usage-chart-hint">
          悬停或点击柱体查看单日分模型明细；点击下方模型图例高亮单一模型。
        </span>
      )}

      {models.length > 0 ? (
        <div className="usage-model-legend" data-testid="usage-model-legend">
          {models.map((model) => {
            const active = props.highlightedModel === model;
            return (
              <button
                key={model}
                type="button"
                className={`usage-legend-btn ${active ? 'active' : ''} ${
                  props.highlightedModel && !active ? 'dimmed' : ''
                }`}
                aria-pressed={active}
                data-model={model}
                onClick={() => props.onHighlightModel(active ? null : model)}
              >
                <span
                  className="usage-swatch"
                  style={{ background: colors.get(model) ?? '#465bb3' }}
                />
                <span className="mono">{model}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
