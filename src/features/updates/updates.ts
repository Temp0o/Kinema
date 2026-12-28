/** Update state in the renderer: automatic checks, the manual check and restarting safely. */
import { create } from 'zustand';
import { toast } from 'sonner';
import { platform, type UpdateCheckResult, type UpdateStatus } from '@/platform';
import { loadPref, savePref } from '@/core/store/uiStore';
import { saveAllWork } from '@/features/projects/desktopIntegration';
import pkg from '../../../package.json';
import { nextCheckDelay, noticeKey } from './updateLogic';

interface UpdatesState {
  status: UpdateStatus;
  /** Notice the user closed (see noticeKey). */
  hidden: string | null;
  autoCheck: boolean;
}

export const useUpdates = create<UpdatesState>()(() => ({
  status: { phase: 'idle' },
  hidden: null,
  autoCheck: loadPref('autoCheckUpdates', true),
}));

let timer: ReturnType<typeof setTimeout> | null = null;

function schedule(last: UpdateCheckResult | null) {
  if (timer) clearTimeout(timer);
  timer = null;
  const { autoCheck, status } = useUpdates.getState();
  if (!autoCheck || status.phase === 'unsupported') return;
  timer = setTimeout(() => {
    // Failures stay silent: the user did not ask for this check.
    platform.updates.check().then(schedule, () => schedule({ outcome: 'error', message: '' }));
  }, nextCheckDelay(last));
}

export function setAutoCheck(on: boolean) {
  savePref('autoCheckUpdates', on);
  useUpdates.setState({ autoCheck: on });
  schedule(null);
}

export function hideNotice() {
  useUpdates.setState((s) => ({ hidden: noticeKey(s.status) }));
}

const releasesAction = { label: 'Open Releases page', onClick: () => void platform.updates.openReleasesPage() };

/** "Check for updates" in the Help menu and Settings: always answers. */
export async function checkForUpdates() {
  const id = 'update-check';
  toast.loading('Checking for updates…', { id });
  const res = await platform.updates.check().catch((): UpdateCheckResult => ({ outcome: 'error', message: 'Something went wrong while checking.' }));
  if (res.outcome === 'unsupported')
    toast.info(`You have Kinema ${pkg.version}`, { id, description: 'This copy does not update itself. New versions are on the Releases page.', action: releasesAction });
  else if (res.outcome === 'current') toast.success('Kinema is up to date', { id, description: `You have the newest version, ${pkg.version}.` });
  else if (res.outcome === 'error') toast.error('Could not check for updates', { id, description: res.message, action: releasesAction });
  else {
    toast.dismiss(id);
    useUpdates.setState({ hidden: null }); // the notice has the details
  }
}

export async function restartAndUpdate() {
  if (!(await saveAllWork())) {
    toast.error('Could not save your changes', { description: 'Kinema was not restarted, so nothing is lost. Check disk space or permissions and try again.' });
    return;
  }
  await platform.updates.restartAndInstall();
}

export function installUpdates() {
  const apply = (status: UpdateStatus) => useUpdates.setState({ status });
  const off = platform.updates.onStatus(apply);
  void platform.updates.status().then((s) => {
    apply(s);
    schedule(null);
  });
  return () => {
    off();
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
