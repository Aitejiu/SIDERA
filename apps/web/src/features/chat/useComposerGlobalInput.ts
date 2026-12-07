import { useEffect, useRef, type RefObject } from 'react';

import { hasOpenOverlay } from '../../shared/ui/overlayStack.js';

export const COMPOSER_INTERACTIVE_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  'button',
  'a[href]',
  'summary',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]'
].join(',');

function eventPath(event: Event): readonly EventTarget[] {
  const path = event.composedPath();
  return path.length > 0 ? path : event.target === null ? [] : [event.target];
}

function pathContainsInteractive(event: Event): boolean {
  return eventPath(event).some(
    (target) => target instanceof Element && target.closest(COMPOSER_INTERACTIVE_SELECTOR) !== null
  );
}

/** True when the browser already owns this key/paste target; never steal it. */
export function isComposerInputTarget(event: Event): boolean {
  if (pathContainsInteractive(event)) return true;
  const active = document.activeElement;
  return (
    active instanceof Element && active.closest(COMPOSER_INTERACTIVE_SELECTOR) !== null
  );
}

function hasTextSelection(): boolean {
  return (window.getSelection()?.toString() ?? '') !== '';
}

export interface ComposerGlobalInputOptions {
  readonly enabled: boolean;
  readonly disabled?: boolean;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly insertText: (text: string) => void;
  readonly onFiles: (files: readonly File[]) => void | Promise<void>;
}

/**
 * Routes stray typing and pasting into the composer only when the page is at
 * rest: no overlay, no selected text, and no focused editable/interactive
 * control. Everything else keeps the browser's native behavior.
 */
export function useComposerGlobalInput(options: ComposerGlobalInputOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const focusComposerAtEnd = () => {
      const textarea = optionsRef.current.textareaRef.current;
      if (textarea === null) return;
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange?.(end, end);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const current = optionsRef.current;
      if (!current.enabled || current.disabled === true) return;
      if (event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.length !== 1) return;
      if (hasOpenOverlay() || hasTextSelection()) return;
      if (isComposerInputTarget(event)) return;

      event.preventDefault();
      current.insertText(event.key);
      window.requestAnimationFrame(focusComposerAtEnd);
    };

    const handlePaste = (event: ClipboardEvent) => {
      const current = optionsRef.current;
      if (!current.enabled || current.disabled === true) return;
      if (event.defaultPrevented) return;
      if (hasOpenOverlay() || hasTextSelection()) return;
      if (isComposerInputTarget(event)) return;
      const data = event.clipboardData;
      if (data === null) return;
      const files = [...data.files];
      if (files.length > 0) {
        event.preventDefault();
        void current.onFiles(files);
        window.requestAnimationFrame(focusComposerAtEnd);
        return;
      }
      const text = data.getData('text/plain');
      if (text === '') return;
      event.preventDefault();
      current.insertText(text);
      window.requestAnimationFrame(focusComposerAtEnd);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('paste', handlePaste, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('paste', handlePaste, true);
    };
  }, []);
}
