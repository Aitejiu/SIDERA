import * as React from 'react';
import type {
  RuntimeUsageAnalyticsResponse,
  RuntimeUsageBreakdownRow
} from '../../shared/types';
import { EmptyState, Tabs } from '../../shared/ui';
import { formatTokenCount, formatUsd, providerLabel } from './runtimeHelpers';

export interface UsageBreakdownTableProps {
  readonly data: RuntimeUsageAnalyticsResponse | null;
}

type Dimension = 'byModel' | 'byProvider' | 'byRuntimeKind' | 'byRole';

const DIMENSION_TABS = [
  { id: 'byModel', label: '按模型' },
  { id: 'byProvider', label: '按供应商' },
  { id: 'byRuntimeKind', label: '按运行时' },
  { id: 'byRole', label: '按智能体' }
] as const;

function dimensionLabel(dimension: Dimension, row: RuntimeUsageBreakdownRow): string {
  if (dimension === 'byProvider') return providerLabel(row.key);
  return row.label || row.roleName || row.key;
}

export function UsageBreakdownTable(props: UsageBreakdownTableProps): React.ReactElement {
  const [dimension, setDimension] = React.useState<Dimension>('byModel');
  const rows = props.data ? props.data[dimension] : [];

  return (
    <div className="card usage-breakdown" data-testid="usage-breakdown">
      <div className="row between wrap">
        <div className="card-title">四维用量排行明细</div>
        <Tabs
          ariaLabel="用量明细维度"
          active={dimension}
          onChange={(next) => setDimension(next as Dimension)}
          tabs={DIMENSION_TABS.map((tab) => ({ id: tab.id, label: tab.label }))}
        />
      </div>
      {!props.data || rows.length === 0 ? (
        <EmptyState title="暂无排行数据" hint="当前筛选条件下没有可展示的四维明细。" />
      ) : (
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>维度</th>
                <th>会话</th>
                <th>请求</th>
                <th>输入</th>
                <th>输出</th>
                <th>Tokens</th>
                <th>费用</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} data-testid={`usage-breakdown-row-${row.key}`}>
                  <td>
                    <div className="col" style={{ gap: 1 }}>
                      <strong>{dimensionLabel(dimension, row)}</strong>
                      {dimensionLabel(dimension, row) !== row.key ? (
                        <span className="small muted mono">{row.key}</span>
                      ) : null}
                    </div>
                  </td>
                  <td className="mono">{row.sessions}</td>
                  <td className="mono">{row.requests}</td>
                  <td className="mono">{formatTokenCount(row.inputTokens)}</td>
                  <td className="mono">{formatTokenCount(row.outputTokens)}</td>
                  <td className="mono">{formatTokenCount(row.totalTokens)}</td>
                  <td className="mono">{formatUsd(row.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
