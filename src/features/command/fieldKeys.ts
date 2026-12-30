/**
 * Keys typed in a side-panel text field belong to the field, except app shortcuts
 * (Ctrl/⌘ + a key that isn't text editing), which pass through. Escape leaves the field.
 */
import type { KeyboardEvent } from 'react';

const TEXT_EDITING = /^(a|c|v|x|y|z)$/i;

export function fieldKeys(e: KeyboardEvent<HTMLElement>, leaveTo?: () => void): void {
  if ((e.ctrlKey || e.metaKey) && !TEXT_EDITING.test(e.key)) return;
  e.stopPropagation();
  if (e.key !== 'Escape') return;
  e.preventDefault();
  const field = e.currentTarget;
  if (leaveTo) leaveTo();
  // nowhere to move to (or the field kept the focus): just leave it
  if (document.activeElement === field) field.blur();
}
