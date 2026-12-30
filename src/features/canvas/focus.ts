/**
 * Canvas and layer-row presses change the selection without moving DOM focus. Blur the focused
 * field first, so it commits to the layer that is still selected and stops taking keys.
 */
export function releaseFocus(keep?: Element | null) {
  const el = document.activeElement;
  if (el instanceof HTMLElement && el !== document.body && el !== keep) el.blur();
}
