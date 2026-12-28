/**
 * Returns to the open project after an unexpected renderer reload or crash. The marker lives in
 * sessionStorage, which survives a reload of the window but not quitting the app, so a normal
 * launch still starts on the projects screen.
 */
import { toast } from 'sonner';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { openProject } from './projectService';

const KEY = 'kinema.session';
/** A project that stays open this long after being restored is not what crashed the window. */
const HEALTHY_MS = 10_000;

interface Session {
  projectId: string;
  pageId: string | null;
  /** a restore of this project is under way (still set on the next start = it crashed again) */
  restoring?: boolean;
}

function read(): Session | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Session | null;
    return s && typeof s.projectId === 'string' ? s : null;
  } catch {
    return null;
  }
}

function write(s: Session | null) {
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: no restore */
  }
}

let restore: Promise<void> = Promise.resolve();
/** Resolves once a pending restore has finished (files opened from the OS wait for it). */
export const sessionRestored = () => restore;

async function restoreSession(s: Session) {
  await openProject(s.projectId);
  if (useUI.getState().projectId !== s.projectId) return; // openProject reported why
  if (s.pageId && useDoc.getState().doc.pages.some((p) => p.id === s.pageId)) useUI.getState().set({ activePageId: s.pageId });
}

let started = false;
let restoring = false;

function track() {
  const ui = useUI.getState();
  write(ui.route === 'editor' && ui.projectId ? { projectId: ui.projectId, pageId: ui.activePageId, ...(restoring ? { restoring } : {}) } : null);
}

function start() {
  if (started) return; // once per page load
  started = true;
  const last = read();
  if (!last || useUI.getState().route !== 'home') return;
  if (last.restoring) {
    // the window died again right after reopening this project: do not loop
    write(null);
    toast.error('Your last project was not reopened', { description: 'Kinema stopped twice while opening it. Your work is saved in the project.' });
    return;
  }
  restoring = true;
  write({ ...last, restoring });
  restore = restoreSession(last).finally(() => {
    setTimeout(() => {
      restoring = false;
      track();
    }, HEALTHY_MS);
  });
}

export function installSessionRestore(): () => void {
  start();
  return useUI.subscribe((s, p) => {
    if (s.route !== p.route || s.projectId !== p.projectId || s.activePageId !== p.activePageId) track();
  });
}
