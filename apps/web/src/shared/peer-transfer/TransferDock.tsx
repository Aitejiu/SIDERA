import * as React from 'react';
import { ArrowDownUp, ChevronDown, ChevronUp, X } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../api';
import { formatBytes } from '../format';
import type { PeerTransferJobDto, PeerTransferListResponse } from '../types';
import {
  cancelLocalTransfer,
  useLocalTransfers,
  type LocalTransferItem
} from './transferBus';

interface DockItem {
  readonly id: string;
  readonly kindLabel: string;
  readonly fileName: string;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly progress: number;
  readonly bytesTransferred: number;
  readonly bytesTotal: number;
  readonly speedBps: number;
  readonly error?: string;
  readonly serverJob: boolean;
}

function localToDock(item: LocalTransferItem): DockItem {
  return {
    id: item.id,
    kindLabel: item.label,
    fileName: item.fileName,
    status: item.status,
    progress: item.progress,
    bytesTransferred: item.bytesTransferred,
    bytesTotal: item.bytesTotal,
    speedBps: item.speedBps,
    ...(item.error ? { error: item.error } : {}),
    serverJob: false
  };
}

function serverToDock(job: PeerTransferJobDto): DockItem {
  const kindLabel = job.relay
    ? '跨机快传 · 互联隧道'
    : '跨机快传 · 直连';
  return {
    id: job.id,
    kindLabel,
    fileName: job.fileName || job.sourcePath,
    status: job.status,
    progress: job.progress,
    bytesTransferred: job.bytesTransferred,
    bytesTotal: job.bytesTotal,
    speedBps: job.speedBps,
    ...(job.error ? { error: job.error } : {}),
    serverJob: true
  };
}

export function TransferDock(): React.ReactElement {
  const [jobs, setJobs] = React.useState<readonly PeerTransferJobDto[]>([]);
  const [collapsed, setCollapsed] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const localTransfers = useLocalTransfers();

  const refresh = React.useCallback(async (): Promise<void> => {
    try {
      const response = await apiFetch<PeerTransferListResponse>('/api/peer-transfer/transfers');
      if (response && Array.isArray(response.transfers)) {
        setJobs(response.transfers.filter((entry): entry is PeerTransferJobDto => Boolean(entry)));
      }
    } catch {
      // Background transfer polling is best-effort.
    }
  }, []);

  React.useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 1200);
    return () => clearInterval(timer);
  }, [refresh]);

  const items: DockItem[] = [
    ...localTransfers.map(localToDock),
    ...jobs.map(serverToDock)
  ];
  const activeCount = items.filter(
    (item) => item.status === 'queued' || item.status === 'running'
  ).length;

  if (items.length === 0) return <></>;

  const cancel = async (item: DockItem): Promise<void> => {
    if (item.serverJob) {
      try {
        await apiRequest(
          'POST',
          `/api/peer-transfer/transfers/${encodeURIComponent(item.id)}/cancel`,
          {}
        );
        await refresh();
      } catch (err) {
        setError(errorMessage(err));
      }
    } else {
      cancelLocalTransfer(item.id);
    }
  };

  return (
    <section
      className={`transfer-dock ${collapsed ? 'collapsed' : ''}`}
      data-testid="transfer-dock"
      aria-label="传输坞"
    >
      <div className="transfer-dock-head">
        <div className="row">
          <ArrowDownUp size={14} aria-hidden="true" />
          <strong>传输坞</strong>
          {activeCount > 0 ? <span className="chip accent">{activeCount} 进行中</span> : null}
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={collapsed ? '展开传输坞' : '折叠传输坞'}
          onClick={() => setCollapsed((previous) => !previous)}
        >
          {collapsed ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </button>
      </div>
      {!collapsed ? (
        <div className="transfer-dock-list">
          {items.length === 0 ? (
            <span className="small muted">暂无上传、下载或跨机传输任务。</span>
          ) : null}
          {error ? <div className="small error-text">{error}</div> : null}
          {items.map((item) => {
            const percent = Math.round(Math.max(0, Math.min(1, item.progress)) * 100);
            const running = item.status === 'running' || item.status === 'queued';
            return (
              <div className="transfer-dock-item" key={item.id} data-testid={`transfer-item-${item.id}`}>
                <div className="row between">
                  <span className="truncate">
                    <strong className="small">{item.kindLabel}</strong> · {item.fileName}
                  </span>
                  <span className="small muted">{item.status}</span>
                </div>
                <div
                  className="progress-bar"
                  role="progressbar"
                  aria-label={`传输进度 ${item.fileName}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <span style={{ width: `${percent}%` }} />
                </div>
                <div className="row between small muted">
                  <span>
                    {percent}% · {formatBytes(item.bytesTransferred)}
                    {item.bytesTotal > 0 ? ` / ${formatBytes(item.bytesTotal)}` : ''}
                    {item.speedBps > 0 ? ` · ${formatBytes(item.speedBps)}/s` : ''}
                  </span>
                  {running ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => void cancel(item)}
                    >
                      <X size={11} aria-hidden="true" />
                      取消
                    </button>
                  ) : null}
                </div>
                {item.error ? <span className="small error-text">{item.error}</span> : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
