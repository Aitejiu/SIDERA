import { useRef, type KeyboardEvent } from 'react';
import { ArrowUp, Square } from 'lucide-react';

import { isDirectoryCommand } from './draft.js';

interface ChatComposerProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSend: (text: string) => Promise<void>;
  readonly onStop: () => Promise<void>;
  readonly sending: boolean;
  readonly stopping: boolean;
  readonly running: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly blockedReason: string | null;
  readonly roleName: string;
}

export function ChatComposer({
  value,
  onChange,
  onSend,
  onStop,
  sending,
  stopping,
  running,
  disabled,
  error,
  blockedReason,
  roleName
}: ChatComposerProps) {
  const composingRef = useRef(false);
  const trimmed = value.trim();
  const directoryCommand = isDirectoryCommand(value);
  const canSend =
    !disabled && !sending && !directoryCommand && blockedReason === null && trimmed !== '';

  const submit = async () => {
    if (!canSend) return;
    await onSend(value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || composingRef.current || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    void submit();
  };

  return (
    <div className="composer-region">
      {error ? (
        <p className="composer-error" role="alert">
          {error}
        </p>
      ) : null}
      {blockedReason ? (
        <p className="composer-hint" role="status">
          {blockedReason}
        </p>
      ) : null}
      {directoryCommand ? (
        <p className="composer-hint" role="status">
          `/cd` 目录切换将在 W11 开放；当前输入已保留，不会作为普通提示发送。
        </p>
      ) : null}
      <div className={`composer${running ? ' composer--running' : ''}`}>
        <textarea
          value={value}
          aria-label={`给 ${roleName} 发消息`}
          placeholder={disabled ? '此聊天已归档，不能继续发送。' : `给 ${roleName} 发消息…`}
          rows={1}
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
        />
        <div className="composer__footer">
          <span className="composer__hint">
            {running ? '当前轮进行中；发送会进入真实队列。' : 'Enter 发送 · Shift+Enter 换行'}
          </span>
          <div className="composer__actions">
            {running ? (
              <button
                type="button"
                className="composer__stop"
                aria-label="停止当前轮"
                title="停止当前轮并暂停队列"
                disabled={stopping}
                onClick={() => void onStop()}
              >
                <Square size={14} aria-hidden="true" />
                <span>{stopping ? '停止中…' : '停止'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="composer__send"
              aria-label="发送消息"
              title={
                disabled
                  ? '聊天已归档'
                  : blockedReason ?? (directoryCommand ? '目录切换尚未开放' : '发送消息')
              }
              disabled={!canSend}
              onClick={() => void submit()}
            >
              <ArrowUp size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
