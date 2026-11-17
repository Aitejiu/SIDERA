import { useEffect, useRef, useState, type RefObject } from 'react';
import { X } from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary
} from './types.js';

interface ChatSettingsDialogProps {
  readonly chat: ChatSummary;
  readonly role: RoleSummary | undefined;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly onClose: () => void;
  readonly onSaved: (chat: ChatSummary) => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
}

export function ChatSettingsDialog({
  chat,
  role,
  configs,
  onClose,
  onSaved,
  returnFocusRef
}: ChatSettingsDialogProps) {
  const config = configs.find((item) => item.runtimeConfigId === role?.runtimeConfigId);
  const roleModel = role?.model ?? config?.model;
  const roleThinking = role?.thinking ?? config?.thinking;
  const initialModel = chat.settings.model;
  const initialThinking = chat.settings.thinking;
  const [modelFollow, setModelFollow] = useState(initialModel === undefined);
  const [thinkingFollow, setThinkingFollow] = useState(initialThinking === undefined);
  const [providerId, setProviderId] = useState(
    initialModel?.providerId ?? roleModel?.providerId ?? ''
  );
  const [modelId, setModelId] = useState(
    initialModel?.modelId ?? roleModel?.modelId ?? ''
  );
  const [variant, setVariant] = useState(initialModel?.variant ?? roleModel?.variant ?? '');
  const [thinkingVariant, setThinkingVariant] = useState(
    initialThinking?.variant ?? roleThinking?.variant ?? ''
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const busyRef = useRef(false);
  const closeRef = useRef(onClose);
  busyRef.current = busy;
  closeRef.current = onClose;

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = dialogRef.current?.querySelector<HTMLElement>('button, input');
    first?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!busyRef.current) closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const focusable = [
        ...dialog.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href]'
        )
      ];
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (document.activeElement === dialog) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const previous = previousFocusRef.current;
      const target =
        previous !== null && previous.isConnected && previous !== document.body
          ? previous
          : returnFocusRef?.current;
      target?.focus();
    };
  }, [returnFocusRef]);

  useEffect(() => {
    if (busy) dialogRef.current?.focus();
  }, [busy]);

  const modelChanged =
    modelFollow !== (initialModel === undefined) ||
    (!modelFollow &&
      (providerId.trim() !== (initialModel?.providerId ?? roleModel?.providerId ?? '') ||
        modelId.trim() !== (initialModel?.modelId ?? roleModel?.modelId ?? '') ||
        variant.trim() !== (initialModel?.variant ?? roleModel?.variant ?? '')));
  const thinkingChanged =
    thinkingFollow !== (initialThinking === undefined) ||
    (!thinkingFollow &&
      thinkingVariant.trim() !==
        (initialThinking?.variant ?? roleThinking?.variant ?? ''));

  const save = async () => {
    if (modelChanged) {
      if (!modelFollow && (providerId.trim() === '' || modelId.trim() === '')) {
        setError('填写 Provider 与 Model，或重新选择跟随角色。');
        return;
      }
    }
    if (thinkingChanged && !thinkingFollow && thinkingVariant.trim() === '') {
      setError('填写 Thinking variant，或重新选择跟随角色。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (!modelChanged && !thinkingChanged) {
        onClose();
        return;
      }
      const next = await chatApi.updateSettings(chat.chatId, {
        expectedRevision: chat.revision,
        ...(modelChanged
          ? {
              model: modelFollow
                ? null
                : {
                    providerId: providerId.trim(),
                    modelId: modelId.trim(),
                    ...(variant.trim() ? { variant: variant.trim() } : {})
                  }
            }
          : {}),
        ...(thinkingChanged
          ? {
              thinking: thinkingFollow ? null : { variant: thinkingVariant.trim() }
            }
          : {})
      });
      onSaved(next);
      onClose();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-busy={busy}
        aria-labelledby="settings-heading"
        tabIndex={-1}
      >
        <header className="settings-dialog__heading">
          <div>
            <p className="overline">本轮设置</p>
            <h2 id="settings-heading">模型与思考覆盖</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭设置"
            title="关闭设置"
            onClick={onClose}
            disabled={busy}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <p className="settings-dialog__note">
          只影响下一轮；不会改写已有聊天的目录、角色配置或运行中的执行。模型与 Thinking 可以分别跟随或覆盖。
        </p>

        <fieldset className="settings-section">
          <legend>模型</legend>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={modelFollow}
              onChange={(event) => {
                setModelFollow(event.target.checked);
                setError(null);
              }}
              disabled={busy}
            />
            <span>跟随角色 / 运行配置</span>
          </label>
          <div className={`settings-fields${modelFollow ? ' is-disabled' : ''}`}>
            <label className="field">
              <span>Provider</span>
              <input
                value={providerId}
                onChange={(event) => setProviderId(event.target.value)}
                disabled={modelFollow || busy}
                placeholder={roleModel?.providerId ?? '未提供'}
              />
            </label>
            <label className="field">
              <span>Model</span>
              <input
                value={modelId}
                onChange={(event) => setModelId(event.target.value)}
                disabled={modelFollow || busy}
                placeholder={roleModel?.modelId ?? '未提供'}
              />
            </label>
            <label className="field">
              <span>Variant（可选）</span>
              <input
                value={variant}
                onChange={(event) => setVariant(event.target.value)}
                disabled={modelFollow || busy}
                placeholder={roleModel?.variant ?? '未提供'}
              />
            </label>
          </div>
        </fieldset>

        <fieldset className="settings-section">
          <legend>Thinking</legend>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={thinkingFollow}
              onChange={(event) => {
                setThinkingFollow(event.target.checked);
                setError(null);
              }}
              disabled={busy}
            />
            <span>跟随角色 / 运行配置</span>
          </label>
          <div className={`settings-fields${thinkingFollow ? ' is-disabled' : ''}`}>
            <label className="field">
              <span>Thinking variant</span>
              <input
                value={thinkingVariant}
                onChange={(event) => setThinkingVariant(event.target.value)}
                disabled={thinkingFollow || busy}
                placeholder={roleThinking?.variant ?? '未提供'}
              />
            </label>
          </div>
        </fieldset>

        <dl className="settings-facts">
          <div>
            <dt>角色</dt>
            <dd>{role?.name ?? '未识别'}</dd>
          </div>
          <div>
            <dt>角色修订</dt>
            <dd>{role ? `r${role.revision}` : '—'}</dd>
          </div>
          <div>
            <dt>当前覆盖</dt>
            <dd>
              模型：{initialModel ? '聊天覆盖' : '跟随角色'} · Thinking：
              {initialThinking ? '聊天覆盖' : '跟随角色'}
            </dd>
          </div>
        </dl>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="settings-dialog__actions">
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void save()}
            disabled={busy}
          >
            {busy ? '保存中…' : '保存设置'}
          </button>
        </div>
      </section>
    </div>
  );
}
