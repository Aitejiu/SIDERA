import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { isTopOverlay, pushOverlay, removeOverlay } from './overlayStack.js';

interface DialogProps {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
  readonly footer: ReactNode;
  readonly onClose: () => void;
  readonly busy?: boolean;
  readonly className?: string;
  readonly fallbackFocus?: () => HTMLElement | null;
}

function focusable(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
    )
  );
}

function firstBodyControl(panel: HTMLElement): HTMLElement | undefined {
  const body = panel.querySelector<HTMLElement>('.config-dialog__body');
  if (body !== null) {
    const control = focusable(body)[0];
    if (control !== undefined) return control;
  }
  return undefined;
}

export function Dialog({
  title,
  description,
  children,
  footer,
  onClose,
  busy = false,
  className,
  fallbackFocus
}: DialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const token = useRef(Symbol('dialog')).current;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const fallbackRef = useRef(fallbackFocus);
  fallbackRef.current = fallbackFocus;
  // Capture before autoFocus moves focus into the dialog during commit.
  const returnFocus = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  );

  useEffect(() => {
    pushOverlay(token);
    return () => removeOverlay(token);
  }, [token]);

  useEffect(() => {
    const first = panel.current ? firstBodyControl(panel.current) ?? focusable(panel.current)[0] : undefined;
    (first ?? panel.current)?.focus();
    return () => {
      if (returnFocus.current?.isConnected) returnFocus.current.focus();
      else fallbackRef.current?.()?.focus();
    };
  }, []);

  useEffect(() => {
    if (!panel.current) return;
    if (busy || !panel.current.contains(document.activeElement)) {
      panel.current.focus();
    }
  }, [busy]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!isTopOverlay(token)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!busy) onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panel.current) return;
      if (!isTopOverlay(token)) return;
      const elements = focusable(panel.current);
      if (elements.length === 0) {
        event.preventDefault();
        panel.current.focus();
        return;
      }
      const first = elements[0]!;
      const last = elements[elements.length - 1]!;
      const active = document.activeElement;
      if (!panel.current.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === panel.current)) {
        event.preventDefault();
        last.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [busy, token]);

  return createPortal(
    <div className="dialog-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={titleId}
        aria-describedby={description === undefined ? undefined : descriptionId}
        className={`config-dialog${className ? ` ${className}` : ''}`}
      >
        <button
          type="button"
          className="config-dialog__close"
          aria-label="关闭弹窗"
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
        <header className="config-dialog__heading">
          <div>
            <h2 id={titleId}>{title}</h2>
            {description ? <p id={descriptionId}>{description}</p> : null}
          </div>
        </header>
        <div className="config-dialog__body">{children}</div>
        <footer className="config-dialog__footer">{footer}</footer>
      </div>
    </div>,
    document.body
  );
}
