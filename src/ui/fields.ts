/**
 * Shared behaviour of the editable fields: uncommitted text and keyboard shortcuts.
 */
import { useRef, useState, type KeyboardEvent } from 'react';
import { combosFor, eventCombo, getCommands, runCommand } from '@/features/shortcuts/shortcuts';

/**
 * Text typed but not committed yet (null = untouched, show the value). `take()`
 * reads and clears it synchronously, so the blur that follows Enter or Escape
 * never commits a second time.
 */
export function useDraft() {
  const [draft, setState] = useState<string | null>(null);
  const ref = useRef<string | null>(null);
  const setDraft = (v: string | null) => {
    ref.current = v;
    setState(v);
  };
  const take = () => {
    const v = ref.current;
    setDraft(null);
    return v;
  };
  return { draft, setDraft, take };
}

/**
 * Keys typed in a field stay in it; Ctrl/⌘/Alt shortcuts still reach the app.
 * Undo / redo stay native while there is uncommitted typing and act on the
 * document otherwise.
 */
export function fieldKeyDown(e: KeyboardEvent, edited: boolean) {
  const mod = e.ctrlKey || e.metaKey;
  if (!(mod || e.altKey) || (mod && !e.altKey && /^[acvx]$/i.test(e.key))) return e.stopPropagation();
  if (edited) return;
  const combo = eventCombo(e.nativeEvent);
  const history = getCommands().find((c) => (c.id === 'edit.undo' || c.id === 'edit.redo') && combosFor(c).includes(combo));
  if (!history) return;
  e.preventDefault();
  e.stopPropagation();
  runCommand(history.id);
}
