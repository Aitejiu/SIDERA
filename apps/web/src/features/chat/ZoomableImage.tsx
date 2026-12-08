import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Minus, Plus, X } from 'lucide-react';

import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { parseWorkspaceFileReference, type WorkspaceFileTarget } from './MarkdownFileLink.js';

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg)$/i;

export function workspaceImageTarget(
  src: string | undefined,
  chatDirectory?: string
): WorkspaceFileTarget | null {
  if (src === undefined || src === '') return null;
  const target = parseWorkspaceFileReference(src, chatDirectory, true);
  if (target === null || !IMAGE_EXTENSIONS.test(target.relativePath)) return null;
  return target;
}

export function workspaceImageUrl(chatId: string, relativePath: string): string {
  return `/api/chats/${encodeURIComponent(chatId)}/workspace/file-preview?path=${encodeURIComponent(relativePath)}`;
}

export interface ZoomableImageProps {
  readonly src: string;
  readonly alt: string;
  readonly chatId?: string;
  readonly chatDirectory?: string;
}

export function ZoomableImage({ src, alt, chatId, chatDirectory }: ZoomableImageProps) {
  const target = workspaceImageTarget(src, chatDirectory);
  const [open, setOpen] = useState(false);
  const [scale, setScale] = useState(1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const tokenRef = useRef<symbol>(Symbol('zoomable-image'));
  const onReturnFocusRef = useRef<() => void>(() => undefined);
  onReturnFocusRef.current = () => triggerRef.current?.focus();

  useEffect(() => {
    if (!open) return;
    pushOverlay(tokenRef.current);
    closeRef.current?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      onReturnFocusRef.current();
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(tokenRef.current);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  if (
    target === null ||
    chatId === undefined ||
    chatDirectory === undefined ||
    chatDirectory.trim() === ''
  ) {
    return null;
  }
  const url = workspaceImageUrl(chatId, target.relativePath);
  const closeLightbox = () => {
    setOpen(false);
    onReturnFocusRef.current();
  };

  return (
    <span className="chat-image-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="chat-image-card"
        aria-label={`放大图片 ${target.relativePath}`}
        onClick={() => {
          setScale(1);
          setOpen(true);
        }}
      >
        <img src={url} alt={alt} loading="lazy" />
      </button>
      {open && typeof document !== 'undefined'
        ? createPortal(
        <div
          className="chat-image-lightbox"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault();
              closeLightbox();
            }
          }}
        >
          <section
            className="chat-image-lightbox__dialog"
            role="dialog"
            aria-modal="true"
            aria-label={`图片预览 ${target.relativePath}`}
          >
            <header className="chat-image-lightbox__head">
              <span>{target.relativePath}</span>
              <div className="chat-image-lightbox__zoom" role="group" aria-label="图片缩放">
                <button
                  type="button"
                  aria-label="缩小图片"
                  onClick={() => setScale((current) => Math.max(0.5, current - 0.25))}
                >
                  <Minus size={14} aria-hidden="true" />
                </button>
                <button type="button" aria-label="重置图片缩放" onClick={() => setScale(1)}>
                  {Math.round(scale * 100)}%
                </button>
                <button
                  type="button"
                  aria-label="放大图片"
                  onClick={() => setScale((current) => Math.min(3, current + 0.25))}
                >
                  <Plus size={14} aria-hidden="true" />
                </button>
              </div>
              <button
                ref={closeRef}
                type="button"
                className="icon-button"
                aria-label="关闭图片预览"
                onClick={closeLightbox}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <div className="chat-image-lightbox__body">
              <img src={url} alt={alt} style={{ transform: `scale(${scale})` }} />
            </div>
          </section>
        </div>,
            document.body
          )
        : null}
    </span>
  );
}

