import { useEffect, useRef, useState } from 'react';
import {
  activeServerTransferPrefixes,
  applyServerJobUpdate,
  cancelTransfer,
  channelLabel,
  confirmRelayTransfer,
  dismissTransfer,
  fetchServerJobs,
  formatBytes,
  formatSpeed,
  reconcileServerJobs,
  transferEventsUrl,
  useTransferTasks,
  type TransferTask
} from '../../shared/upload-client';
import { usePageVisible } from '../../shared/page-visibility';

function TransferRow({ task }: { readonly task: TransferTask }) {
  const channel = channelLabel(task.channel);
  const isConfirm = task.status === 'confirm_relay';
  return (
    <li className={`peerTransferTask ${task.status}`} data-task-id={task.id}>
      <div className="line wrap peerTransferTop">
        <span className="grow cut peerTransferName" title={task.name}>
          {task.name}
        </span>
        {task.targetLabel && (
          <small className="peerTransferTarget cut">→ {task.targetLabel}</small>
        )}
        {channel && <span className="peerChannelTag">{channel}</span>}
      </div>
      {isConfirm ? (
        <div className="peerRelayConfirm" role="alertdialog" aria-label="中转确认">
          <span>超过直传/免确认阈值，确认走中转继续发送</span>
          {task.relayConfirm && (
            <small>
              {typeof task.relayConfirm.sizeBytes === 'number'
                ? `文件 ${formatBytes(task.relayConfirm.sizeBytes)}`
                : ''}
              {typeof task.relayConfirm.softSingleLimitBytes === 'number'
                ? `${typeof task.relayConfirm.sizeBytes === 'number' ? ' · ' : ''}免确认阈值 ${formatBytes(
                    task.relayConfirm.softSingleLimitBytes
                  )}`
                : ''}
              {typeof task.relayConfirm.sizeBytes !== 'number' &&
              typeof task.relayConfirm.softSingleLimitBytes !== 'number'
                ? task.relayConfirm.message || '经中转发送将消耗公网流量'
                : ''}
            </small>
          )}
          <div className="line wrap">
            <button
              type="button"
              className="primary peerConfirmRelayBtn"
              onClick={() => confirmRelayTransfer(task.id)}
            >
              确认走中转继续发送
            </button>
            <button type="button" onClick={() => cancelTransfer(task.id)}>
              取消
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="line peerTransferMeta">
            <progress
              value={Math.max(0, Math.min(100, task.percent))}
              max={100}
              aria-label={`${task.name} 传输进度`}
            />
            <small className="peerTabular">{Math.round(task.percent)}%</small>
            {task.status === 'active' && (
              <small className="peerTabular">{formatSpeed(task.bytesPerSecond)}</small>
            )}
            {task.status === 'done' && <small>已完成</small>}
            {task.status === 'cancelled' && <small>已取消</small>}
            {task.status === 'error' && (
              <small role="alert">{task.error || '传输失败'}</small>
            )}
          </div>
          {task.message && task.status === 'active' && (
            <small className="peerTransferNote">{task.message}</small>
          )}
          <div className="line peerTransferActions">
            {task.status === 'active' ? (
              <button
                type="button"
                aria-label={`取消传输 ${task.name}`}
                disabled={Boolean(task.cancelling)}
                onClick={() => cancelTransfer(task.id)}
              >
                {task.cancelling ? '取消中…' : '取消'}
              </button>
            ) : (
              <button
                type="button"
                aria-label={`关闭 ${task.name}`}
                onClick={() => dismissTransfer(task.id)}
              >
                关闭
              </button>
            )}
          </div>
        </>
      )}
    </li>
  );
}

export function TransferDock() {
  const tasks = useTransferTasks();
  const visible = usePageVisible();
  const [expanded, setExpanded] = useState(false);
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const prefixes = activeServerTransferPrefixes(tasks);
  const prefixKey = prefixes.join('|');

  useEffect(() => {
    if (!visible || prefixes.length === 0 || typeof EventSource === 'undefined') return;
    const sources: Array<{
      source: EventSource;
      listener: (event: Event) => void;
    }> = [];
    for (const prefix of prefixes) {
      const source = new EventSource(transferEventsUrl(prefix));
      const handleData = (event: MessageEvent) => {
        try {
          const payload = JSON.parse(String(event.data));
          const job = payload?.job ?? payload?.data?.job ?? payload?.data ?? payload;
          if (job && typeof job === 'object') applyServerJobUpdate(job, prefix);
        } catch {
          /* ignore malformed event payloads */
        }
      };
      const handleMessage = (event: MessageEvent) => handleData(event);
      const listener = (event: Event) => handleMessage(event as MessageEvent);
      source.onmessage = handleMessage;
      try {
        source.addEventListener('job.updated', listener);
      } catch {
        /* ignore */
      }
      sources.push({ source, listener });
    }
    // Keep native EventSource auto-reconnect: never close manually on error.
    return () => {
      for (const { source, listener } of sources) {
        try {
          source.removeEventListener('job.updated', listener);
        } catch {
          /* ignore */
        }
        try {
          source.close();
        } catch {
          /* ignore */
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefixKey, visible]);

  useEffect(() => {
    if (tasks.length === 0) setExpanded(false);
  }, [tasks.length]);

  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible || wasVisible) return;
    const activePrefixes = activeServerTransferPrefixes(tasksRef.current);
    if (activePrefixes.length === 0) return;
    for (const prefix of activePrefixes) {
      void fetchServerJobs(prefix)
        .then((jobs) => {
          reconcileServerJobs(jobs, prefix);
        })
        .catch(() => undefined);
    }
  }, [visible]);

  if (tasks.length === 0) return null;
  const activeTasks = tasks.filter((task) => task.status === 'active');
  const activeCount = activeTasks.length;
  const totalActiveBytes = activeTasks.reduce((sum, task) => sum + (task.total || 0), 0);
  const loadedActiveBytes = activeTasks.reduce(
    (sum, task) => sum + Math.min(task.loaded || 0, task.total || task.loaded || 0),
    0
  );
  const overallPercent =
    activeCount > 0
      ? totalActiveBytes > 0
        ? Math.max(0, Math.min(100, (loadedActiveBytes / totalActiveBytes) * 100))
        : 0
      : 100;
  const totalSpeed = activeTasks.reduce((sum, task) => sum + (task.bytesPerSecond || 0), 0);
  const summaryText =
    activeCount > 0
      ? `传输中 ${Math.round(overallPercent)}% · ${formatSpeed(totalSpeed)}`
      : '传输任务';
  const singleActive =
    tasks.length === 1 && tasks[0] && tasks[0].status === 'active' ? tasks[0] : null;
  const hasFinished = tasks.some(
    (task) => task.status !== 'active' && task.status !== 'confirm_relay'
  );

  return (
    <div
      className={`transferDock peerTransferDock${expanded ? ' expanded' : ''}`}
      role="region"
      aria-label="传输进度"
    >
      <div className="transferDockHead line">
        <strong className="grow cut peerTransferSummary">{summaryText}</strong>
        {singleActive && (
          <button
            type="button"
            className="peerDockInlineCancel"
            aria-label={`取消传输 ${singleActive.name}`}
            disabled={Boolean(singleActive.cancelling)}
            onClick={() => cancelTransfer(singleActive.id)}
          >
            {singleActive.cancelling ? '取消中…' : '取消'}
          </button>
        )}
        <button
          type="button"
          className="peerTransferToggle"
          aria-expanded={expanded}
          aria-label={expanded ? '收起传输详情' : '展开传输详情'}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      </div>
      <ul className="transferList">
        {tasks.map((task) => (
          <TransferRow key={task.id} task={task} />
        ))}
      </ul>
      {hasFinished && (
        <div className="peerDockFooter line">
          <button
            type="button"
            className="peerDockDismiss"
            onClick={() => {
              for (const task of [...tasks]) {
                if (task.status !== 'active' && task.status !== 'confirm_relay') {
                  dismissTransfer(task.id);
                }
              }
            }}
          >
            清除已完成
          </button>
        </div>
      )}
    </div>
  );
}
