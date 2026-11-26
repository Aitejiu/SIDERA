import { useCallback, useEffect, useRef, useState } from 'react';

import { chatApi } from '../../shared/api/client.js';
import type { ChatTurnSnapshot, ChatTurnSnapshotReason } from './types.js';

type SnapshotState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'data'; readonly result: ChatTurnSnapshot }
  | { readonly kind: 'error'; readonly message: string };

export interface TurnSnapshotPanelProps {
  readonly chatId: string;
  readonly executionId: string;
  /** Test seam; production uses the same-origin Chat API. */
  readonly load?: (
    chatId: string,
    executionId: string,
    signal: AbortSignal
  ) => Promise<ChatTurnSnapshot>;
}

function reasonLabel(reason: ChatTurnSnapshotReason): string {
  switch (reason) {
    case 'turn_in_progress':
      return '本轮仍在进行中，尚无最终快照。';
    case 'execution_state_unverified':
      return '执行结果尚未确认，不读取本轮快照。';
    case 'native_input_missing':
      return '缺少原生输入身份，无法定位本轮。';
    case 'preparation_missing':
    case 'session_missing':
      return '该执行的 Native 上下文不完整。';
    case 'session_busy':
      return '原生会话忙或归属正在变化，暂不读取。';
    case 'directory_changed':
      return '项目目录已变化，不能安全归属本轮快照。';
    case 'process_not_available':
      return '原始 Native 进程当前不可用。';
    case 'native_adapter_unsupported':
    case 'native_version_unsupported':
      return '当前 Native 适配器不支持本轮快照。';
    case 'native_identity_unverified':
    case 'native_idle_unverified':
    case 'native_response_invalid':
    case 'native_unavailable':
      return '原生快照无法安全核对，未展示内容。';
    case 'native_response_too_large':
      return '原生响应超过安全上限，已停止读取。';
    case 'request_not_authorized':
      return '未获授权读取本轮快照。';
    case 'runtime_closed':
      return 'Runtime 已关闭。';
    default:
      return '本轮快照不可用。';
  }
}

function fileStatusLabel(status: 'added' | 'deleted' | 'modified'): string {
  return status === 'added' ? '新增' : status === 'deleted' ? '删除' : '修改';
}

function patchStatusLabel(status: 'available' | 'truncated' | 'omitted'): string {
  return status === 'available' ? '可查看' : status === 'truncated' ? '已截断' : '正文省略';
}

export function TurnSnapshotPanel({
  chatId,
  executionId,
  load
}: TurnSnapshotPanelProps) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<SnapshotState>({ kind: 'idle' });
  const [copied, setCopied] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const ownerRef = useRef(`${chatId}\u0000${executionId}`);

  useEffect(() => {
    ownerRef.current = `${chatId}\u0000${executionId}`;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setOpen(false);
    setState({ kind: 'idle' });
    setCopied(null);
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [chatId, executionId]);

  const request = useCallback(async () => {
    const owner = `${chatId}\u0000${executionId}`;
    if (ownerRef.current !== owner) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setOpen(true);
    setState({ kind: 'loading' });
    setCopied(null);
    try {
      const result = await (
        load ??
        ((nextChatId, nextExecutionId, signal) =>
          chatApi.getChatTurnSnapshot(nextChatId, nextExecutionId, signal))
      )(chatId, executionId, controller.signal);
      if (controller.signal.aborted || ownerRef.current !== owner) return;
      setState({ kind: 'data', result });
    } catch {
      if (controller.signal.aborted || ownerRef.current !== owner) return;
      setState({ kind: 'error', message: '本轮快照读取失败。' });
    }
  }, [chatId, executionId, load]);

  const close = (): void => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setOpen(false);
    setState({ kind: 'idle' });
    setCopied(null);
    triggerRef.current?.focus();
  };

  const copy = async (key: string, text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
    } catch {
      setCopied(null);
    }
  };

  return (
    <div className="turn-snapshot">
      <button
        type="button"
        ref={triggerRef}
        className="quiet-button turn-snapshot__trigger"
        aria-expanded={open}
        onClick={() => (open ? close() : void request())}
      >
        本轮快照差异
      </button>
      {open ? (
        <section className="turn-snapshot__panel" aria-label="本轮快照差异">
          <div className="turn-snapshot__heading">
            <strong>本轮快照差异 · Native turn snapshot</strong>
            <button type="button" className="quiet-button" onClick={close}>
              收起
            </button>
          </div>
          <p className="trace-note">
            这是原生 turn 快照，可能包含 steer 或共享项目的并发差异；不是当前
            Agent 独占改动，也不是共享 Git diff。
          </p>
          {state.kind === 'loading' ? (
            <p className="trace-note" role="status">
              读取中…
            </p>
          ) : null}
          {state.kind === 'error' ? (
            <p className="trace-note" role="alert">
              {state.message}未展示原生错误正文。
            </p>
          ) : null}
          {state.kind === 'data' && state.result.status !== 'ready' ? (
            <p className="trace-note" role="status">
              {reasonLabel(state.result.reasonCode)}
            </p>
          ) : null}
          {state.kind === 'data' && state.result.status === 'ready' ? (
            <div className="turn-snapshot__body">
              {state.result.files.length === 0 ? (
                <p className="trace-note">
                  {state.result.more || state.result.truncated
                    ? '没有可安全展示的差异条目；部分内容被省略或限制，不能视为没有修改。'
                    : '原生没有返回快照差异；这不表示没有修改。'}
                </p>
              ) : (
                <ul className="turn-snapshot__files">
                  {state.result.files.map((file, index) => {
                    const key = `${index}:${file.file}`;
                    return (
                      <li key={key} className="turn-snapshot__file">
                        <div className="turn-snapshot__file-heading">
                          <code>{file.file}</code>
                          <span>{fileStatusLabel(file.status)}</span>
                          <span>
                            +{file.additions} / -{file.deletions}
                          </span>
                          <span>{patchStatusLabel(file.patchStatus)}</span>
                          {file.more ? <span>该文件原生标记更多内容</span> : null}
                        </div>
                        {file.patch ? (
                          <>
                            <pre className="turn-snapshot__patch">{file.patch}</pre>
                            <button
                              type="button"
                              className="trace-copy__button"
                              aria-label={`复制 ${file.file} 快照差异`}
                              onClick={() => void copy(key, file.patch!)}
                            >
                              {copied === key ? '已复制' : '复制'}
                            </button>
                          </>
                        ) : (
                          <p className="trace-note">
                            无可用正文预览；不把空 patch 当作没有修改。
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {state.result.more ? (
                <p className="trace-note">有差异条目未显示（原生或本地限制）。</p>
              ) : null}
              {state.result.truncated ? (
                <p className="trace-note">部分差异已被截断或省略；以上不是完整差异。</p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
