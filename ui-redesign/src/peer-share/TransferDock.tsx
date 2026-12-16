import { useEffect } from 'react';
import {
  applyServerJobUpdate,
  cancelTransfer,
  channelLabel,
  confirmRelayTransfer,
  dismissTransfer,
  formatBytes,
  formatSpeed,
  hasActiveServerTransfer,
  transferEventsUrl,
  useTransferTasks,
  type TransferTask
} from './uploadClient';
import { usePageVisible } from '../remote-access/RemoteAccess';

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
          {task.message && task.status === 'active' && task.message !== 'server' && (
            <small className="peerTransferNote">{task.message}</small>
          )}
          <div className="line peerTransferActions">
            {task.status === 'active' ? (
              <button
                type="button"
                aria-label={`取消传输 ${task.name}`}
                onClick={() => cancelTransfer(task.id)}
              >
                取消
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
  const needsServerEvents = hasActiveServerTransfer(tasks);

  useEffect(() => {
    if (!needsServerEvents || !visible || typeof EventSource === 'undefined') return;
    const source = new EventSource(transferEventsUrl());
    const handleData = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(String(event.data));
        const job = payload?.job ?? payload?.data?.job ?? payload?.data ?? payload;
        if (job && typeof job === 'object') applyServerJobUpdate(job);
      } catch {
        /* ignore malformed event payloads */
      }
    };
    const listener = (event: Event) => handleData(event as MessageEvent);
    source.onmessage = (event: MessageEvent) => handleData(event);
    try {
      source.addEventListener('job.updated', listener);
    } catch {
      /* ignore */
    }
    source.onerror = () => {
      try {
        source.close();
      } catch {
        /* ignore */
      }
    };
    return () => {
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
    };
  }, [needsServerEvents, visible]);

  if (tasks.length === 0) return null;
  const activeCount = tasks.filter((task) => task.status === 'active').length;
  const hasFinished = tasks.some(
    (task) => task.status !== 'active' && task.status !== 'confirm_relay'
  );

  return (
    <div className="transferDock" role="region" aria-label="传输进度">
      <div className="transferDockHead line wrap">
        <strong className="grow">
          {activeCount > 0 ? `正在传输 ${activeCount} 项` : '传输任务'}
        </strong>
        {hasFinished && (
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
        )}
      </div>
      <ul className="transferList">
        {tasks.map((task) => (
          <TransferRow key={task.id} task={task} />
        ))}
      </ul>
    </div>
  );
}
