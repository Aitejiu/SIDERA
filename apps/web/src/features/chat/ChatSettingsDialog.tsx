import { useEffect, useState } from 'react';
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
}

export function ChatSettingsDialog({
  chat,
  role,
  configs,
  onClose,
  onSaved
}: ChatSettingsDialogProps) {
  const config = configs.find((item) => item.runtimeConfigId === role?.runtimeConfigId);
  const roleModel = role?.model ?? config?.model;
  const roleThinking = role?.thinking ?? config?.thinking;
  const hasModelOverride = chat.settings.model !== undefined;
  const hasThinkingOverride = chat.settings.thinking !== undefined;
  const [followRole, setFollowRole] = useState(!hasModelOverride && !hasThinkingOverride);
  const [providerId, setProviderId] = useState(
    chat.settings.model?.providerId ?? roleModel?.providerId ?? ''
  );
  const [modelId, setModelId] = useState(
    chat.settings.model?.modelId ?? roleModel?.modelId ?? ''
  );
  const [variant, setVariant] = useState(
    chat.settings.model?.variant ?? roleModel?.variant ?? ''
  );
  const [thinkingVariant, setThinkingVariant] = useState(
    chat.settings.thinking?.variant ?? ''
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = followRole
        ? await chatApi.updateSettings(chat.chatId, {
            expectedRevision: chat.revision,
            model: null,
            thinking: null
          })
        : await chatApi.updateSettings(chat.chatId, {
            expectedRevision: chat.revision,
            model: {
              providerId: providerId.trim(),
              modelId: modelId.trim(),
              ...(variant.trim() ? { variant: variant.trim() } : {})
            },
            thinking: thinkingVariant.trim()
              ? { variant: thinkingVariant.trim() }
              : null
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
        className="settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-heading"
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
          只影响下一轮；不会改写已有聊天的目录、角色配置或运行中的执行。取消“跟随角色”后请填写 Provider 与 Model。
        </p>

        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={followRole}
            onChange={(event) => {
              setFollowRole(event.target.checked);
              setError(null);
            }}
            disabled={busy}
          />
          <span>跟随角色 / 运行配置</span>
        </label>

        <div className={`settings-fields${followRole ? ' is-disabled' : ''}`}>
          <label className="field">
            <span>Provider</span>
            <input
              value={providerId}
              onChange={(event) => setProviderId(event.target.value)}
              disabled={followRole || busy}
              placeholder={roleModel?.providerId ?? '未提供'}
            />
          </label>
          <label className="field">
            <span>Model</span>
            <input
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
              disabled={followRole || busy}
              placeholder={roleModel?.modelId ?? '未提供'}
            />
          </label>
          <label className="field">
            <span>Variant（可选）</span>
            <input
              value={variant}
              onChange={(event) => setVariant(event.target.value)}
              disabled={followRole || busy}
              placeholder={roleModel?.variant ?? '未提供'}
            />
          </label>
          <label className="field">
            <span>Thinking（可选）</span>
            <input
              value={thinkingVariant}
              onChange={(event) => setThinkingVariant(event.target.value)}
              disabled={followRole || busy}
              placeholder={roleThinking?.variant ?? '未提供'}
            />
          </label>
        </div>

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
              {hasModelOverride || hasThinkingOverride
                ? '已设置聊天覆盖'
                : '跟随角色'}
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
            disabled={
              busy ||
              (!followRole &&
                (providerId.trim() === '' || modelId.trim() === ''))
            }
          >
            {busy ? '保存中…' : '保存设置'}
          </button>
        </div>
      </section>
    </div>
  );
}
