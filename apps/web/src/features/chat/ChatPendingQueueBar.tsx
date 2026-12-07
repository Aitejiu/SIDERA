import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, CornerDownRight, List, Pencil, Trash2 } from 'lucide-react';

import type { ChatInput } from './types.js';

export function pendingQueueTargetLabel(input: ChatInput): string {
  const text = input.text.trim();
  if (text !== '') return text.slice(0, 40);
  const attachments = input.attachments?.map((attachment) => attachment.filename) ?? [];
  if (attachments.length > 0) return `附件：${attachments.join('、')}`;
  const refs =
    input.projectRefs?.map((ref) =>
      ref.lineStart === undefined
        ? ref.relativePath
        : `${ref.relativePath}:${ref.lineStart}-${ref.lineEnd}`
    ) ?? [];
  if (refs.length > 0) return `引用：${refs.join('、')}`;
  return '排队消息';
}

function queuePreview(input: ChatInput): string {
  const text = input.text.trim();
  if (text !== '') return text;
  return pendingQueueTargetLabel(input);
}

function formatQueueTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export interface ChatPendingQueueBarProps {
  readonly chatId: string;
  readonly inputs: readonly ChatInput[];
  readonly pendingBusy: string | null;
  readonly interruptEligible: boolean;
  readonly priorityBusy: boolean;
  readonly onEdit: (input: ChatInput, text: string) => Promise<void>;
  readonly onWithdraw: (input: ChatInput) => Promise<unknown>;
  readonly onWithdrawAndFill: (input: ChatInput) => Promise<unknown>;
  readonly onInterrupt: (input: ChatInput) => Promise<void>;
}

export function ChatPendingQueueBar({
  chatId,
  inputs,
  pendingBusy,
  interruptEligible,
  priorityBusy,
  onEdit,
  onWithdraw,
  onWithdrawAndFill,
  onInterrupt
}: ChatPendingQueueBarProps) {
  const pending = useMemo(
    () =>
      [...inputs]
        .filter((input) => input.status === 'pending')
        .sort((left, right) => left.queueOrder - right.queueOrder),
    [inputs]
  );
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    if (editingId === null) return;
    if (!pending.some((input) => input.inputId === editingId)) {
      setEditingId(null);
      setEditText('');
      setEditError(null);
    }
  }, [editingId, pending]);

  if (pending.length === 0) return null;
  const visible = expanded ? pending : pending.slice(0, 3);
  const hiddenCount = pending.length - visible.length;
  const busy = pendingBusy !== null;

  return (
    <div
      className="chat-pending-queue"
      aria-live="polite"
      aria-busy={busy || priorityBusy}
    >
      <section
        className="chat-pending-queue__drawer"
        aria-label={`待发队列 ${pending.length} 条`}
      >
        <header className="chat-pending-queue__head">
          <span className="chat-pending-queue__title">
            <List size={13} aria-hidden="true" />
            待发队列 · {pending.length} 条
          </span>
          {pending.length > 3 ? (
            <button
              type="button"
              className="quiet-button chat-pending-queue__toggle"
              onClick={() => setExpanded((current) => !current)}
            >
              {expanded ? '收起' : `展开其余 ${pending.length - 3} 条`}
              <ChevronDown
                size={12}
                aria-hidden="true"
                className={expanded ? 'is-flipped' : undefined}
              />
            </button>
          ) : null}
        </header>
        <ul className="chat-pending-queue__list">
          {visible.map((input) => {
            const editing = editingId === input.inputId;
            const rowBusy = pendingBusy === input.inputId;
            const steerable =
              interruptEligible && input.kind === 'message' && input.chatId === chatId;
            return (
              <li
                className="chat-pending-queue__row"
                key={input.inputId}
                aria-label={`${queuePreview(input)} · 排队中`}
              >
                <span className="chat-pending-queue__row-main">
                  <CornerDownRight
                    size={13}
                    className="chat-pending-queue__row-icon"
                    aria-hidden="true"
                  />
                  {editing ? (
                    <span className="chat-pending-queue__editor">
                      <textarea
                        value={editText}
                        rows={3}
                        aria-label="编辑排队中的消息"
                        onChange={(event) => {
                          setEditText(event.target.value);
                          setEditError(null);
                        }}
                      />
                      <span className="chat-pending-queue__editor-actions">
                        <button
                          type="button"
                          className="quiet-button"
                          disabled={rowBusy}
                          onClick={() => {
                            setEditingId(null);
                            setEditText('');
                            setEditError(null);
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="primary-button"
                          disabled={
                            rowBusy ||
                            (editText.trim() === '' &&
                              (input.projectRefs?.length ?? 0) === 0 &&
                              (input.attachments?.length ?? 0) === 0)
                          }
                          onClick={async () => {
                            setEditError(null);
                            try {
                              await onEdit(input, editText);
                              setEditingId(null);
                              setEditText('');
                            } catch (error) {
                              setEditError(
                                error instanceof Error ? error.message : String(error)
                              );
                            }
                          }}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="quiet-button"
                          aria-label="撤回并填入输入框"
                          disabled={rowBusy}
                          onClick={() => void onWithdrawAndFill(input)}
                        >
                          撤回并填入输入框
                        </button>
                      </span>
                      {editError !== null ? (
                        <span className="chat-pending-queue__error" role="alert">
                          {editError}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <span
                      className="chat-pending-queue__row-text"
                      data-preview={queuePreview(input)}
                      aria-hidden="true"
                      title={queuePreview(input)}
                    />
                  )}
                </span>
                <span className="chat-pending-queue__row-meta">
                  {!editing ? (
                    <span className="chat-pending-queue__time">
                      {formatQueueTime(input.createdAt)}
                    </span>
                  ) : null}
                  <span className="chat-pending-queue__actions">
                    {!editing ? (
                      <button
                        type="button"
                        className="quiet-button chat-pending-queue__action"
                        aria-label="编辑"
                        disabled={busy}
                        onClick={() => {
                          setEditingId(input.inputId);
                          setEditText(input.text);
                          setEditError(null);
                        }}
                      >
                        <Pencil size={12} aria-hidden="true" />
                        编辑
                      </button>
                    ) : null}
                    {steerable ? (
                      <button
                        type="button"
                        className="quiet-button chat-pending-queue__action chat-pending-queue__steer"
                        aria-label={`中断并发送：${pendingQueueTargetLabel(input)}`}
                        disabled={busy || priorityBusy}
                        onClick={() => void onInterrupt(input)}
                      >
                        <CornerDownRight size={12} aria-hidden="true" />
                        立即切入
                      </button>
                    ) : null}
                    {!editing ? (
                      <button
                        type="button"
                        className="quiet-button chat-pending-queue__action"
                        aria-label="撤回"
                        disabled={busy}
                        onClick={() => void onWithdraw(input)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        撤回
                      </button>
                    ) : null}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
        {hiddenCount > 0 ? (
          <p className="chat-pending-queue__more">还有 {hiddenCount} 条已折叠</p>
        ) : null}
      </section>
    </div>
  );
}
