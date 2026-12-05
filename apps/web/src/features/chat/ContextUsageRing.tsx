import { useEffect, useRef, useState } from 'react';
import { Minimize2, X } from 'lucide-react';

import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';

export interface ActiveContextUsage {
  readonly contextTokens: number;
  readonly contextWindow: number;
}

export interface ContextUsageRingProps {
  readonly contextUsage: ActiveContextUsage | null;
  readonly manualCompactionSupported: boolean;
  readonly manualCompactionDisabledReason: string | null;
  readonly compacting: boolean;
  readonly error?: string | null;
  readonly onCompact?: () => Promise<void> | void;
}

const TOKEN_FORMATTER = new Intl.NumberFormat('en-US');

export function ContextUsageRing({
  contextUsage,
  manualCompactionSupported,
  manualCompactionDisabledReason,
  compacting,
  error = null,
  onCompact
}: ContextUsageRingProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverStyle = useContainedPopoverStyle(triggerRef, open, 300, 'end');

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  if (contextUsage === null && !compacting) {
    return null;
  }

  const ratio =
    contextUsage !== null && contextUsage.contextWindow > 0
      ? Math.min(1, Math.max(0, contextUsage.contextTokens / contextUsage.contextWindow))
      : 0;
  const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - ratio);

  const severityClass =
    percent >= 95 ? ' is-critical' : percent >= 85 ? ' is-warning' : '';

  const detailTitle = compacting
    ? '正在压缩上下文…'
    : contextUsage !== null
      ? `上下文占用：${TOKEN_FORMATTER.format(contextUsage.contextTokens)} / ${TOKEN_FORMATTER.format(contextUsage.contextWindow)} tokens`
      : '上下文压缩';

  const compactDisabled =
    compacting ||
    !manualCompactionSupported ||
    manualCompactionDisabledReason !== null ||
    onCompact === undefined;

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-context-ring${severityClass}${compacting ? ' is-compacting' : ''}`}
        aria-label="上下文占用与压缩"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={detailTitle}
        onClick={() => setOpen((current) => !current)}
      >
        <svg
          className="composer-context-ring__svg"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          aria-hidden="true"
        >
          <circle
            className="composer-context-ring__track"
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            strokeWidth="2"
          />
          <circle
            className="composer-context-ring__fill"
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 8 8)"
          />
        </svg>
        <span className="composer-context-ring__pct tabular-nums">
          {compacting ? '压缩中…' : `${percent}%`}
        </span>
      </button>

      {open ? (
        <div
          ref={popoverRef}
          className="composer-popover composer-context-popover"
          role="dialog"
          aria-label="上下文占用"
          style={popoverStyle}
        >
          <div className="composer-popover__head">
            <strong>上下文占用</strong>
            <button
              type="button"
              className="composer-popover__close"
              aria-label="关闭上下文面板"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>

          <p className="composer-context-popover__metrics tabular-nums">
            {contextUsage !== null
              ? `${TOKEN_FORMATTER.format(contextUsage.contextTokens)} / ${TOKEN_FORMATTER.format(contextUsage.contextWindow)} tokens（${percent}%）`
              : '正在执行上下文压缩…'}
          </p>

          <button
            type="button"
            className="quiet-button composer-context-popover__action"
            disabled={compactDisabled}
            onClick={async () => {
              if (compactDisabled || onCompact === undefined) return;
              setOpen(false);
              await onCompact();
              triggerRef.current?.focus();
            }}
          >
            <Minimize2 size={13} aria-hidden="true" />
            <span>{compacting ? '正在压缩上下文…' : '立即压缩上下文 (/compact)'}</span>
          </button>

          {!manualCompactionSupported ? (
            <p className="composer-popover__status" role="status">
              当前运行时不支持手动压缩。
            </p>
          ) : manualCompactionDisabledReason ? (
            <p className="composer-popover__status" role="status">
              {manualCompactionDisabledReason}
            </p>
          ) : null}

          {error ? (
            <p className="composer-popover__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
