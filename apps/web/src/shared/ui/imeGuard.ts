/**
 * Dual-signal IME composition guard adapted from Munder Difflin's imeGuard:
 * checks both `isComposing === true` and legacy WebKit/Chromium `keyCode`/`which === 229`
 * so confirming a Chinese/Japanese/Korean IME candidate with Enter never submits.
 */
export interface ComposingKeyLikeEvent {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly which?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
    readonly which?: number;
  };
}

export function isComposingKey(event: ComposingKeyLikeEvent | null | undefined): boolean {
  if (!event) return false;
  const native = event.nativeEvent;
  return (
    native?.isComposing === true ||
    event.isComposing === true ||
    native?.keyCode === 229 ||
    event.keyCode === 229 ||
    native?.which === 229 ||
    event.which === 229
  );
}
