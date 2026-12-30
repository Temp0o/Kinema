/**
 * Desktop integration (Electron): flush unsaved work before the window closes, and
 * open .kinema files launched from the OS (Explorer double-click / "Open with").
 */
import { toast } from 'sonner';
import { platform } from '@/platform';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { flushLibrary } from '@/features/library/libraryStore';
import { commitTextEditing } from '@/features/canvas/textEditing';
import { sessionRestored } from './sessionRestore';
import { closeProject, currentProject, importKinemaBytes, openProject, saveCurrent } from './projectService';

/** Write everything unsaved to disk. Resolves to false when the open project or the library could not be saved. */
export async function saveAllWork(): Promise<boolean> {
  // blur alone is not enough for canvas text: an unfocused window keeps the editor open
  commitTextEditing();
  (document.activeElement as HTMLElement | null)?.blur?.();
  const doc = useDoc.getState();
  if (doc.tx) doc.commitTransaction();
  const st = useDoc.getState();
  const dirty = !!currentProject() && st.revision !== st.savedRevision;
  const [project, library] = await Promise.all([dirty ? saveCurrent({ silent: true }) : true, flushLibrary().catch(() => false)]);
  return project && library;
}

/** Reload the window after saving; the open project comes back (see sessionRestore). */
export async function reloadApp() {
  if (!(await saveAllWork().catch(() => false))) {
    toast.error('Could not save your changes', { description: 'The window was not reloaded so nothing is lost. Check disk space or permissions and try again.' });
    return;
  }
  if (platform.window) platform.window.reload();
  else location.reload();
}

async function openKinemaFile(file: { name: string; data: Uint8Array }) {
  await sessionRestored();
  const id = await importKinemaBytes(file.data);
  if (!id) return; // importKinemaBytes reports its own errors
  if (useUI.getState().route === 'editor') await closeProject();
  await openProject(id);
  if (currentProject()?.id === id) toast.success(`Opened “${file.name.replace(/\.kinema$/i, '')}”`);
}

export function installDesktopIntegration() {
  const w = platform.window;
  if (!w) return;
  const offClose = w.onBeforeClose(saveAllWork);
  const offNotice = w.onNotice((n) => toast.warning(n.title, { description: n.detail, duration: Infinity, closeButton: true }));
  const offOpen = w.onOpenFile((f) => void openKinemaFile(f));
  w.rendererReady();
  return () => {
    offClose();
    offNotice();
    offOpen();
  };
}
