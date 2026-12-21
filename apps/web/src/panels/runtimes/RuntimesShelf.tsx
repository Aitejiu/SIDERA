import * as React from 'react';
import { Cpu, RefreshCw } from 'lucide-react';
import type {
  RuntimeCheckUpdatesResponse,
  RuntimeOverviewEntry
} from '../../shared/types';
import { RuntimeBadge, Spinner } from '../../shared/ui';
import { runtimeBrandLabel } from './runtimeHelpers';

export interface RuntimesShelfProps {
  readonly runtimes: readonly RuntimeOverviewEntry[];
  readonly loading: boolean;
  readonly selectedId: string;
  readonly probeBusy: boolean;
  readonly updateResult: RuntimeCheckUpdatesResponse | null;
  readonly onSelect: (runtimeId: string) => void;
  readonly onProbeAll: () => void;
  readonly machineScope?: React.ReactNode;
}

export function RuntimesShelf(props: RuntimesShelfProps): React.ReactElement {
  return (
    <aside className="panel-shelf">
      {props.machineScope}
      <div className="shelf-head">
        <div className="shelf-title-row">
          <h1>运行时</h1>
          <button
            type="button"
            className="btn subtle sm"
            onClick={props.onProbeAll}
            disabled={props.probeBusy}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {props.probeBusy ? '探测中…' : '重新探测'}
          </button>
        </div>
        <span className="small muted">本机 CLI 安装状态、Magpie 用量费用与 OAR 驱动维护</span>
      </div>
      <div className="shelf-list">
        <button
          type="button"
          className={`shelf-item ${props.selectedId === 'overview' ? 'active' : ''}`}
          aria-label="全部运行时汇总"
          onClick={() => props.onSelect('overview')}
        >
          <Cpu size={20} aria-hidden="true" style={{ marginTop: 3 }} />
          <span className="shelf-item-main">
            <span className="shelf-item-title">全部运行时汇总</span>
            <span className="small muted">全部运行时总览 · Magpie 用量费用看板与更新检查</span>
          </span>
        </button>
        {props.loading ? (
          <Spinner label="探测本机运行时…" />
        ) : (
          props.runtimes.map((runtime) => {
            const installed = runtime.probe?.installed === true;
            const update = props.updateResult?.runtimes?.[runtime.id];
            const displayName = runtimeBrandLabel(runtime);
            return (
              <button
                key={runtime.id}
                type="button"
                className={`shelf-item ${props.selectedId === runtime.id ? 'active' : ''}`}
                onClick={() => props.onSelect(runtime.id)}
              >
                <span className="shelf-item-main">
                  <span className="shelf-item-title">
                    <span>{displayName}</span>
                    <span className={`badge-dot ${installed ? 'ok' : 'warn'}`} />
                    {update?.updateAvailable ? <span className="chip accent">有更新</span> : null}
                    {update?.managedExternally ? (
                      <span className="chip warn">外部托管</span>
                    ) : null}
                  </span>
                  <span className="shelf-item-sub">
                    <RuntimeBadge runtimeId={runtime.id} />
                    <span>{installed ? (runtime.probe?.version ?? '已安装') : '未安装'}</span>
                  </span>
                  {runtime.binaryPath ? (
                    <span className="shelf-item-meta">
                      <span className="chip accent">自定义路径</span>
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
