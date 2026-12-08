import { useEffect, useRef, type RefObject } from 'react';
import { X } from 'lucide-react';

import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';

export interface AttachmentLightboxProps {
  readonly src: string;
  readonly filename: string;
  readonly onClose: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
}

export function AttachmentLightbox({
  src,
  filename,
  onClose,
  returnFocusRef
}: AttachmentLightboxProps) {
  const tokenRef = useRef<symbol>(Symbol('attachment-lightbox'));
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pushOverlay(tokenRef.current);
    closeRef.current?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      removeOverlay(tokenRef.current);
      const previous = previousFocusRef.current;
      const target =
        previous !== null && previous.isConnected
          ? previous
          : returnFocusRef?.current ?? null;
      target?.focus();
    };
  }, [returnFocusRef]);

  return (
    <div
      className="attachment-lightbox"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onCloseRef.current();
      }}
    >
      <section
        className="attachment-lightbox__dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`图片附件 ${filename}`}
      >
        <header className="attachment-lightbox__head">
          <strong>{filename}</strong>
          <button
            ref={closeRef}
            type="button"
            className="icon-button"
            aria-label="关闭图片预览"
            title="关闭图片预览"
            onClick={() => onCloseRef.current()}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="attachment-lightbox__body">
          <img src={src} alt={filename} />
        </div>
      </section>
    </div>
  );
}
