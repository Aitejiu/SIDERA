import * as React from 'react';
import { Pencil, Send, X } from 'lucide-react';
import type { QueuedInput } from '../../shared/types';

export interface PendingQueueBarProps {
  readonly queuedInputs: readonly QueuedInput[];
  readonly busy: boolean;
  readonly onEdit: (queueId: string, text: string) => Promise<void> | void;
  readonly onSteer: (queueId: string) => Promise<void> | void;
  readonly onWithdraw: (queueId: string) => Promise<void> | void;
}

export function PendingQueueBar(props: PendingQueueBarProps): React.ReactElement | null {
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editText, setEditText] = React.useState('');
  const [savingId, setSavingId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (editingId && !props.queuedInputs.some((item) => item.queueId === editingId)) {
      setEditingId(null);
      setEditText('');
    }
  }, [editingId, props.queuedInputs]);

  if (props.queuedInputs.length === 0) return null;

  return (
    <div className="queue-list pending-queue-bar" aria-label="排队中的消息">
      <div className="row between wrap">
        <span className="small muted">待发队列 · {props.queuedInputs.length} 条</span>
        <span className="small muted">可编辑、立即切入 Steer 或撤回</span>
      </div>
      {props.queuedInputs.map((item) => {
        const isEditing = editingId === item.queueId;
        return (
          <div className="queue-item pending-queue-item" key={item.queueId}>
            {isEditing ? (
              <>
                <input
                  className="input grow"
                  aria-label="编辑排队消息文本"
                  value={editText}
                  onChange={(event) => setEditText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      const text = editText.trim();
                      if (text.length === 0) return;
                      setSavingId(item.queueId);
                      void Promise.resolve(props.onEdit(item.queueId, text)).finally(() => {
                        setSavingId(null);
                        setEditingId(null);
                        setEditText('');
                      });
                    } else if (event.key === 'Escape') {
                      setEditingId(null);
                      setEditText('');
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={props.busy || savingId === item.queueId || editText.trim().length === 0}
                  onClick={() => {
                    const text = editText.trim();
                    if (text.length === 0) return;
                    setSavingId(item.queueId);
                    void Promise.resolve(props.onEdit(item.queueId, text)).finally(() => {
                      setSavingId(null);
                      setEditingId(null);
                      setEditText('');
                    });
                  }}
                >
                  保存
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    setEditingId(null);
                    setEditText('');
                  }}
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <span className="truncate grow">{item.text}</span>
                <div className="row wrap">
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={props.busy}
                    aria-label="编辑排队消息"
                    onClick={() => {
                      setEditingId(item.queueId);
                      setEditText(item.text);
                    }}
                  >
                    <Pencil size={12} aria-hidden="true" />
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn subtle sm"
                    disabled={props.busy}
                    aria-label="打断并立即发送 Steer"
                    title="打断当前回合并立即发送这条排队消息"
                    onClick={() => void props.onSteer(item.queueId)}
                  >
                    <Send size={12} aria-hidden="true" />
                    ↱ 打断并立即发送 Steer
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={props.busy}
                    onClick={() => void props.onWithdraw(item.queueId)}
                  >
                    <X size={12} aria-hidden="true" />
                    撤回
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
