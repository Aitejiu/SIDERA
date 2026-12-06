import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Check, Search, X } from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeModel
} from './types.js';

interface ChatSettingsDialogProps {
  readonly chat: ChatSummary;
  readonly role: RoleSummary | undefined;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtime?: RuntimeInstallation;
  readonly nativeModels?: readonly RuntimeNativeModel[];
  readonly onClose: () => void;
  readonly onSaved: (chat: ChatSummary) => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
}

function modelKey(model: { providerId: string; modelId: string }): string {
  return `${model.providerId}\0${model.modelId}`;
}

export function ChatSettingsDialog({
  chat,
  role,
  configs,
  runtime,
  nativeModels = [],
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
  const [searchQuery, setSearchQuery] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(nativeModels.length === 0);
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
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [href]'
        )
      ].filter((element) => {
        if (element.tagName === 'SUMMARY' && busyRef.current) return false;
        const details = element.closest('details');
        return details === null || details.open;
      });
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const firstFocusable = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (document.activeElement === dialog) {
        event.preventDefault();
        (event.shiftKey ? last : firstFocusable).focus();
      } else if (event.shiftKey && document.activeElement === firstFocusable) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        firstFocusable.focus();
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

  const effectiveProviderId = modelFollow
    ? roleModel?.providerId ?? ''
    : providerId;
  const effectiveModelId = modelFollow ? roleModel?.modelId ?? '' : modelId;
  const selectedNativeModel = useMemo(
    () =>
      nativeModels.find(
        (model) =>
          model.providerId === effectiveProviderId &&
          model.modelId === effectiveModelId
      ),
    [effectiveModelId, effectiveProviderId, nativeModels]
  );

  const thinkingOptions = useMemo(() => {
    const options = new Set<string>();
    for (const effort of selectedNativeModel?.efforts ?? []) {
      if (effort.trim() !== '') options.add(effort);
    }
    if (selectedNativeModel?.defaultEffort !== undefined) {
      options.add(selectedNativeModel.defaultEffort);
    }
    return [...options];
  }, [selectedNativeModel]);

  const filteredModels = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (query === '') return nativeModels;
    return nativeModels.filter((model) => {
      const haystack = [
        model.displayName ?? '',
        model.providerId,
        model.modelId,
        ...(model.efforts ?? [])
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [nativeModels, searchQuery]);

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

  const modelHasThinkingLevels = (model: RuntimeNativeModel | undefined): boolean =>
    model !== undefined &&
    ((model.efforts?.length ?? 0) > 0 || model.defaultEffort !== undefined);

  const legalThinkingFor = (model: RuntimeNativeModel | undefined): string | undefined => {
    if (model === undefined) return undefined;
    const supported = new Set(model.efforts ?? []);
    if (model.defaultEffort !== undefined) supported.add(model.defaultEffort);
    const current = thinkingFollow ? roleThinking?.variant ?? '' : thinkingVariant;
    if (current === '' || supported.has(current)) return undefined;
    return model.defaultEffort ?? model.efforts?.[0];
  };

  const chooseModel = (model: RuntimeNativeModel) => {
    setModelFollow(false);
    setProviderId(model.providerId);
    setModelId(model.modelId);
    setVariant('');
    if (!modelHasThinkingLevels(model)) {
      setThinkingFollow(true);
      setThinkingVariant('');
    } else {
      const replacement = legalThinkingFor(model);
      if (replacement !== undefined) {
        setThinkingFollow(false);
        setThinkingVariant(replacement);
      }
    }
    setError(null);
  };

  const chooseFollowModel = () => {
    setModelFollow(true);
    const roleNative = nativeModels.find(
      (model) =>
        model.providerId === roleModel?.providerId &&
        model.modelId === roleModel?.modelId
    );
    if (roleNative !== undefined && !modelHasThinkingLevels(roleNative)) {
      setThinkingFollow(true);
      setThinkingVariant('');
    } else {
      const replacement = legalThinkingFor(roleNative);
      if (replacement !== undefined) {
        setThinkingFollow(false);
        setThinkingVariant(replacement);
      }
    }
    setError(null);
  };

  const chooseThinking = (effort: string) => {
    setThinkingFollow(false);
    setThinkingVariant(effort);
    setError(null);
  };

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

  const selectedLabel = modelFollow
    ? roleModel === undefined
      ? '跟随角色（角色未提供默认模型）'
      : `${roleModel.modelId}${roleModel.variant ? ` · ${roleModel.variant}` : ''}`
    : `${modelId || '未选择模型'}${variant ? ` · ${variant}` : ''}`;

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
        className="settings-dialog settings-dialog--model-picker"
        role="dialog"
        aria-modal="true"
        aria-busy={busy}
        aria-labelledby="settings-heading"
        tabIndex={-1}
      >
        <header className="settings-dialog__heading">
          <div>
            <h2 id="settings-heading">模型与思考覆盖</h2>
            <p className="settings-dialog__subhead">
              {runtime?.kind ?? '当前运行时'} · {selectedLabel}
            </p>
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
          只影响下一轮；不会改写已有聊天的目录、角色配置或运行中的执行。
        </p>

        <div className="settings-picker-actions">
          <button
            type="button"
            className="quiet-button"
            disabled={busy}
            onClick={() => {
              setModelFollow(true);
              setThinkingFollow(true);
              setError(null);
            }}
          >
            恢复跟随智能体默认
          </button>
        </div>

        <fieldset className="settings-section settings-model-section">
          <legend>模型</legend>
          {nativeModels.length === 0 ? (
            <p className="settings-dialog__status" role="status">
              当前 CLI 未返回可用模型列表；可在下方高级项手动填写。
            </p>
          ) : (
            <>
              <label className="settings-model-search">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="搜索模型"
                  placeholder="搜索模型名称或标识…"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  disabled={busy}
                />
              </label>
              <button
                type="button"
                className={`settings-model-follow${modelFollow ? ' is-selected' : ''}`}
                aria-pressed={modelFollow}
                disabled={busy}
                onClick={chooseFollowModel}
              >
                <span>
                  <strong>跟随角色 / 运行配置</strong>
                  <small>
                    {roleModel === undefined
                      ? '角色未提供默认模型'
                      : `${roleModel.providerId} / ${roleModel.modelId}`}
                  </small>
                </span>
                {modelFollow ? <Check size={14} aria-hidden="true" /> : null}
              </button>
              <div className="settings-model-list" role="listbox" aria-label="可用模型">
                {filteredModels.length === 0 ? (
                  <p className="settings-dialog__status" role="status">
                    没有匹配的模型。
                  </p>
                ) : (
                  filteredModels.map((model) => {
                    const selected =
                      !modelFollow &&
                      model.providerId === providerId &&
                      model.modelId === modelId;
                    return (
                      <button
                        key={modelKey(model)}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`settings-model-option${selected ? ' is-selected' : ''}`}
                        disabled={busy}
                        onClick={() => chooseModel(model)}
                      >
                        <span className="settings-model-option__main">
                          <strong>{model.displayName ?? model.modelId}</strong>
                          <small>
                            {model.providerId} / {model.modelId}
                          </small>
                        </span>
                        <span className="settings-model-option__meta">
                          {model.efforts !== undefined && model.efforts.length > 0 ? (
                            <small>{model.efforts.join(' · ')}</small>
                          ) : null}
                          {selected ? <Check size={14} aria-hidden="true" /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </>
          )}
        </fieldset>

        <fieldset className="settings-section">
          <legend>思考强度</legend>
          {thinkingOptions.length > 0 ? (
            <div className="settings-effort-row" role="group" aria-label="思考强度">
              <button
                type="button"
                className={`settings-effort${thinkingFollow ? ' is-selected' : ''}`}
                aria-pressed={thinkingFollow}
                disabled={busy}
                onClick={() => {
                  setThinkingFollow(true);
                  setError(null);
                }}
              >
                跟随默认
              </button>
              {thinkingOptions.map((effort) => (
                <button
                  key={effort}
                  type="button"
                  className={`settings-effort${
                    !thinkingFollow && thinkingVariant === effort ? ' is-selected' : ''
                  }`}
                  aria-pressed={!thinkingFollow && thinkingVariant === effort}
                  disabled={busy}
                  onClick={() => chooseThinking(effort)}
                >
                  {effort}
                </button>
              ))}
            </div>
          ) : (
            <p className="settings-dialog__status" role="status">
              当前模型未返回思考档位；可在下方高级项手动填写。
            </p>
          )}
        </fieldset>

        <details
          className="settings-advanced"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary>手动输入模型标识（高级）</summary>
          <fieldset className="settings-section">
            <legend>模型覆盖</legend>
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
            <legend>思考覆盖</legend>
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
        </details>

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
              模型：{initialModel ? '聊天覆盖' : '跟随角色'} · 思考：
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
