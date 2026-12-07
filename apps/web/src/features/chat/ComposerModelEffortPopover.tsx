import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, RotateCcw, Search } from 'lucide-react';

import type {
  ModelSelection,
  RuntimeNativeModel,
  ThinkingSelection
} from './types.js';
import { formatEffortLabel } from '../roles/RuntimeModelSelectors.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';

function modelKey(model: { providerId: string; modelId: string }): string {
  return `${model.providerId}\0${model.modelId}`;
}

export interface ComposerModelEffortApplyPatch {
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
}

export interface ComposerModelEffortPopoverProps {
  readonly summaryLabel: string;
  readonly summaryTitle?: string;
  readonly nativeModels?: readonly RuntimeNativeModel[];
  readonly currentModel?: ModelSelection;
  readonly currentThinking?: ThinkingSelection;
  readonly roleModel?: ModelSelection;
  readonly roleThinking?: ThinkingSelection;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string | null;
  readonly error?: string | null;
  readonly externalOpenSignal?: number;
  readonly onApply: (patch: ComposerModelEffortApplyPatch) => Promise<void> | void;
  readonly onReturnFocus?: () => void;
  readonly buttonClassName?: string;
}

export function ComposerModelEffortPopover({
  summaryLabel,
  summaryTitle,
  nativeModels = [],
  currentModel,
  currentThinking,
  roleModel,
  roleThinking,
  busy = false,
  disabled = false,
  disabledReason = null,
  error = null,
  externalOpenSignal = 0,
  onApply,
  onReturnFocus,
  buttonClassName
}: ComposerModelEffortPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [manualProvider, setManualProvider] = useState(
    currentModel?.providerId ?? roleModel?.providerId ?? ''
  );
  const [manualModel, setManualModel] = useState(
    currentModel?.modelId ?? roleModel?.modelId ?? ''
  );
  const [manualError, setManualError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol('composer-model-effort'));
  const lastSignalRef = useRef(externalOpenSignal);
  const popoverStyle = useContainedPopoverStyle(triggerRef, open, 392, 'start', 'up');

  const effectiveModel = currentModel ?? roleModel;
  const selectedNativeModel = useMemo(
    () =>
      effectiveModel === undefined
        ? undefined
        : nativeModels.find(
            (model) =>
              model.providerId === effectiveModel.providerId &&
              model.modelId === effectiveModel.modelId
          ),
    [effectiveModel, nativeModels]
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
    const trimmed = query.trim().toLowerCase();
    if (trimmed === '') return nativeModels;
    return nativeModels.filter((model) =>
      [model.displayName ?? '', model.providerId, model.modelId]
        .join(' ')
        .toLowerCase()
        .includes(trimmed)
    );
  }, [nativeModels, query]);

  useEffect(() => {
    if (externalOpenSignal === lastSignalRef.current) return;
    lastSignalRef.current = externalOpenSignal;
    if (!disabled && disabledReason === null) setOpen(true);
  }, [disabled, disabledReason, externalOpenSignal]);

  useEffect(() => {
    if (!open) return;
    setManualProvider(effectiveModel?.providerId ?? '');
    setManualModel(effectiveModel?.modelId ?? '');
    setManualError(null);
  }, [effectiveModel?.modelId, effectiveModel?.providerId, open]);

  useEffect(() => {
    if (!open) return;
    pushOverlay(tokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (dialogRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      (onReturnFocus ?? (() => triggerRef.current?.focus()))();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(tokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onReturnFocus, open]);

  const triggerDisabled = disabled || busy || disabledReason !== null;

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer__model-pill composer-ghost-pill${open ? ' is-open' : ''}${
          buttonClassName === undefined ? '' : ` ${buttonClassName}`
        }`}
        aria-label="模型与思考设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={disabledReason ?? summaryTitle ?? '调整当前对话的模型与思考强度'}
        disabled={triggerDisabled}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="composer-model-trigger__text">{summaryLabel}</span>
        <ChevronDown
          size={14}
          className="composer-model-trigger__caret"
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          ref={dialogRef}
          className="composer-popover composer-model-effort-popover"
          role="dialog"
          aria-label="模型与思考设置"
          aria-busy={busy}
          style={popoverStyle}
        >
          <div className="composer-popover__head">
            <strong>模型与思考</strong>
            <button
              type="button"
              className="quiet-button composer-model-effort__reset"
              disabled={busy || (currentModel === undefined && currentThinking === undefined)}
              onClick={() => void onApply({ model: null, thinking: null })}
            >
              <RotateCcw size={12} aria-hidden="true" />
              恢复默认
            </button>
          </div>
          <label className="composer-model-search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              autoFocus
              value={query}
              aria-label="搜索模型"
              placeholder="搜索模型名称或标识…"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>

          {nativeModels.length === 0 ? (
            <div className="composer-model-manual" role="group" aria-label="手动填写模型">
              <p className="composer-popover__status">
                当前 CLI 未返回可用模型列表；可手动填写 Provider 与 Model。
              </p>
              <label>
                <span>Provider</span>
                <input
                  value={manualProvider}
                  aria-label="手动 Provider"
                  onChange={(event) => {
                    setManualProvider(event.target.value);
                    setManualError(null);
                  }}
                />
              </label>
              <label>
                <span>Model</span>
                <input
                  value={manualModel}
                  aria-label="手动 Model"
                  onChange={(event) => {
                    setManualModel(event.target.value);
                    setManualError(null);
                  }}
                />
              </label>
              <button
                type="button"
                className="primary-button"
                disabled={
                  busy || manualProvider.trim() === '' || manualModel.trim() === ''
                }
                onClick={() => {
                  if (manualProvider.trim() === '' || manualModel.trim() === '') {
                    setManualError('填写 Provider 与 Model 后再应用。');
                    return;
                  }
                  void onApply({
                    model: {
                      providerId: manualProvider.trim(),
                      modelId: manualModel.trim()
                    }
                  });
                }}
              >
                应用模型
              </button>
              {manualError !== null ? (
                <p className="composer-popover__error" role="alert">
                  {manualError}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="composer-model-list" role="listbox" aria-label="可用模型">
              <button
                type="button"
                role="option"
                aria-selected={currentModel === undefined}
                className={`composer-model-option${
                  currentModel === undefined ? ' is-selected' : ''
                }`}
                disabled={busy}
                onClick={() => void onApply({ model: null })}
              >
                <span className="composer-model-option__main">
                  <strong>跟随智能体默认</strong>
                  <small>
                    {roleModel === undefined
                      ? '未提供默认模型'
                      : `${roleModel.providerId} / ${roleModel.modelId}`}
                  </small>
                </span>
                {currentModel === undefined ? (
                  <Check size={13} aria-hidden="true" />
                ) : null}
              </button>
              {filteredModels.length === 0 ? (
                <p className="composer-popover__empty">没有匹配的模型。</p>
              ) : (
                filteredModels.map((model) => {
                  const selected =
                    currentModel !== undefined &&
                    modelKey(currentModel) === modelKey(model);
                  return (
                    <button
                      key={modelKey(model)}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`composer-model-option${selected ? ' is-selected' : ''}`}
                      disabled={busy}
                      onClick={() =>
                        void onApply({
                          model: {
                            providerId: model.providerId,
                            modelId: model.modelId
                          }
                        })
                      }
                    >
                      <span className="composer-model-option__main">
                        <strong>{model.displayName ?? model.modelId}</strong>
                        <small>
                          {model.providerId} / {model.modelId}
                        </small>
                      </span>
                      <span className="composer-model-option__meta">
                        {(model.efforts?.length ?? 0) > 0 ? (
                          <small>{model.efforts!.join(' · ')}</small>
                        ) : null}
                        {selected ? <Check size={13} aria-hidden="true" /> : null}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          <div className="composer-effort-group" role="group" aria-label="思考强度">
            {thinkingOptions.length > 0 ? (
              <>
                <button
                  type="button"
                  className={`composer-effort${
                    currentThinking === undefined ? ' is-selected' : ''
                  }`}
                  aria-pressed={currentThinking === undefined}
                  disabled={busy}
                  onClick={() => void onApply({ thinking: null })}
                >
                  跟随默认
                  {roleThinking?.variant !== undefined ? (
                    <small>{formatEffortLabel(roleThinking.variant)}</small>
                  ) : null}
                </button>
                {thinkingOptions.map((effort) => {
                  const selected = currentThinking?.variant === effort;
                  return (
                    <button
                      key={effort}
                      type="button"
                      className={`composer-effort${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => void onApply({ thinking: { variant: effort } })}
                    >
                      {formatEffortLabel(effort)}
                    </button>
                  );
                })}
              </>
            ) : (
              <p className="composer-popover__status">
                {nativeModels.length === 0
                  ? '当前运行时没有可确认的思考档位。'
                  : '当前模型未返回可用思考档位。'}
              </p>
            )}
          </div>

          {error !== null ? (
            <p className="composer-popover__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
