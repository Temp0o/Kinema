/**
 * In-app updates: IPC, state and installing. Nothing is downloaded or installed unless the user
 * asks for it, and the renderer can only send intents (no URLs, paths or versions).
 */
import { app, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { UpdateCheckResult, UpdateStatus } from '../src/platform/types';
import { describeUpdateError, testFeed, unsupportedReason } from './updatePolicy';
import type { KinemaUpdater } from './updaterCore';

const RELEASES_URL = 'https://github.com/Temp0o/Kinema/releases';
const PROGRESS_INTERVAL = 250;
/** Time constant (ms) of the displayed download speed. */
const SPEED_WINDOW = 5000;

export function registerUpdater(deps: {
  /** main.ts's `fromEditor`-guarded ipcMain.handle. */
  handle: (channel: string, fn: (e: IpcMainInvokeEvent) => unknown) => void;
  getWindow: () => BrowserWindow | null;
}) {
  const feed = testFeed(app.isPackaged, process.env.KINEMA_UPDATE_TEST_FEED);
  const reason = feed
    ? null
    : unsupportedReason({
        platform: process.platform,
        isPackaged: app.isPackaged,
        env: process.env,
        hasUninstaller: existsSync(path.join(path.dirname(process.execPath), `Uninstall ${path.basename(process.execPath)}`)),
      });

  let status: UpdateStatus = reason ? { phase: 'unsupported', reason } : { phase: 'idle' };
  let updater: KinemaUpdater | null = null;
  let checking: Promise<UpdateCheckResult> | null = null;
  let restartAfterInstall = false;

  const setStatus = (next: UpdateStatus) => {
    status = next;
    const wc = deps.getWindow()?.webContents;
    if (wc && !wc.isDestroyed()) wc.send('update:changed', status);
  };

  const load = async () => (updater ??= new (await import('./updaterCore')).KinemaUpdater(feed));

  async function runCheck(): Promise<UpdateCheckResult> {
    const before = status;
    setStatus({ ...before, phase: 'checking' });
    try {
      const res = await (await load()).checkForUpdates();
      if (!res?.isUpdateAvailable) {
        setStatus({ phase: 'idle' });
        return { outcome: 'current' };
      }
      const { version, files } = res.updateInfo;
      setStatus({ phase: 'available', version, fullSize: files[0]?.size });
      return { outcome: 'available' };
    } catch (e) {
      console.warn('[updater] check failed:', (e as Error)?.message);
      setStatus(before); // an update found earlier stays on offer
      return { outcome: 'error', message: describeUpdateError(e) };
    }
  }

  async function download() {
    if (status.phase !== 'available' || !updater) return;
    const offer: UpdateStatus = { phase: 'available', version: status.version, fullSize: status.fullSize };
    setStatus({ ...offer, phase: 'downloading' });
    let cancelled = false;
    cancelDownload = () => {
      cancelled = true;
      updater?.cancelDownload();
    };
    let sentAt = 0;
    let last: { at: number; received: number } | null = null;
    let speed = 0;
    try {
      await updater.download(({ received, total, retrying }) => {
        const now = Date.now();
        if (!retrying && !status.retrying && now - sentAt < PROGRESS_INTERVAL && received < total) return;
        if (last && now > last.at && received >= last.received) {
          const weight = 1 - Math.exp((last.at - now) / SPEED_WINDOW);
          const current = ((received - last.received) * 1000) / (now - last.at);
          speed = speed ? speed + weight * (current - speed) : current;
        }
        last = { at: now, received };
        sentAt = now;
        setStatus({ ...offer, phase: 'downloading', ...(total ? { received, total, bytesPerSecond: Math.round(speed) } : {}), retrying });
      });
      setStatus({ ...offer, phase: 'ready' });
    } catch (e) {
      if (!cancelled) console.warn('[updater] download failed:', (e as Error)?.message);
      setStatus(cancelled ? offer : { ...offer, error: describeUpdateError(e) });
    } finally {
      cancelDownload = () => {};
    }
  }
  let cancelDownload = () => {};

  deps.handle('update:status', () => status);
  deps.handle('update:check', (): UpdateCheckResult | Promise<UpdateCheckResult> => {
    if (status.phase === 'unsupported') return { outcome: 'unsupported' };
    if (status.phase === 'downloading' || status.phase === 'ready') return { outcome: 'busy' };
    return (checking ??= runCheck().finally(() => (checking = null)));
  });
  deps.handle('update:download', () => void download());
  deps.handle('update:cancel', () => cancelDownload());
  deps.handle('update:install', () => {
    if (status.phase !== 'ready') return;
    restartAfterInstall = true;
    // The normal close path: main.ts lets the renderer save, then the app quits and `quit` runs below.
    // electron-updater's quitAndInstall would start the installer, which kills the app, before that.
    deps.getWindow()?.close();
  });
  deps.handle('update:releases', () => shell.openExternal(RELEASES_URL));

  // Not emitted when Windows itself shuts down, so an update never starts during a shutdown.
  app.on('quit', (_e, exitCode) => {
    if (exitCode === 0 && status.phase === 'ready') updater?.install(true, restartAfterInstall);
  });

  return {
    /** The window stayed open after all (unsaved work): a later quit must not restart the app. */
    installPostponed: () => void (restartAfterInstall = false),
  };
}
