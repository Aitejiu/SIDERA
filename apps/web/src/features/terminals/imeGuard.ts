/**
 * Dual-signal IME composition guard adapted from Munder Difflin's imeGuard:
 * checks both `isComposing === true` and legacy WebKit/Chromium `keyCode === 229`
 * so confirming a Chinese/Japanese/Korean IME candidate with Enter never submits.
 */
export interface KeyLikeEvent {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

export function isComposingKey(event: KeyLikeEvent): boolean {
  const src = event.nativeEvent ?? event;
  return src.isComposing === true || src.keyCode === 229;
}
