import { useEffect, useRef, useState } from 'react';

import { isComposingKey } from './imeGuard.js';

export interface InlineTitleInputProps {
  readonly initialValue: string;
  readonly ariaLabel: string;
  readonly onSubmit: (value: string) => void;
  readonly onCancel: () => void;
  readonly maxLength?: number;
  readonly className?: string;
}

/**
 * IME-safe inline title editor. Mounts focused with the current text selected;
 * Enter commits and Escape cancels only when no IME composition is active.
 * A document-level capture pointerdown outside the input commits the edit, so
 * clicking another row never silently discards the typed title.
 */
export function InlineTitleInput({
  initialValue,
  ariaLabel,
  onSubmit,
  onCancel,
  maxLength = 200,
  className
}: InlineTitleInputProps) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const settledRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const handlePointerDown = (event: PointerEvent) => {
      const input = inputRef.current;
      if (input === null) return;
      if (input.contains(event.target as Node)) return;
      const targetEl =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      if (targetEl !== null && targetEl.closest('[data-inline-rename-action="true"]') !== null) {
        return;
      }
      if (settledRef.current) return;
      settledRef.current = true;
      onSubmitRef.current(valueRef.current);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, []);

  const submit = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onSubmit(valueRef.current);
  };
  const cancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className={className ?? 'inline-title-input'}
      value={value}
      maxLength={maxLength}
      aria-label={ariaLabel}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onBlur={(event) => {
        // A click on a non-focusable surface may not produce a pointerdown
        // target change; committing on blur keeps the edit durable, except when
        // focus intentionally moves to a companion inline-rename action button.
        if (
          event.relatedTarget instanceof Element &&
          event.relatedTarget.closest('[data-inline-rename-action="true"]') !== null
        ) {
          return;
        }
        if (!settledRef.current) submit();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isComposingKey(event)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          submit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancel();
        }
      }}
    />
  );
}
