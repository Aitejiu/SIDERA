const overlayStack: symbol[] = [];

/** Marks an overlay as the most recently opened one. */
export function pushOverlay(token: symbol): void {
  const existing = overlayStack.lastIndexOf(token);
  if (existing >= 0) overlayStack.splice(existing, 1);
  overlayStack.push(token);
}

/** Removes an overlay without disturbing the ordering of the others. */
export function removeOverlay(token: symbol): void {
  const index = overlayStack.lastIndexOf(token);
  if (index >= 0) overlayStack.splice(index, 1);
}

/** Escape and Tab trapping only belong to the overlay currently on top. */
export function isTopOverlay(token: symbol): boolean {
  return overlayStack.length > 0 && overlayStack[overlayStack.length - 1] === token;
}

/** True while any overlay (dialog, menu, palette) is open. */
export function hasOpenOverlay(): boolean {
  return overlayStack.length > 0;
}
