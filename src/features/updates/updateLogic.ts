/** Pure update logic for the UI: when to check next and how progress is worded. */
import type { UpdateCheckResult, UpdateStatus } from '@/platform';

const MINUTE = 60_000;
export const FIRST_CHECK_DELAY = 20_000;
export const CHECK_INTERVAL = 6 * 60 * MINUTE;
export const RETRY_INTERVAL = 30 * MINUTE;

/** Wait before the next automatic check; sooner after a failed one (e.g. started while offline). */
export function nextCheckDelay(last: UpdateCheckResult | null): number {
  if (!last) return FIRST_CHECK_DELAY;
  return last.outcome === 'error' ? RETRY_INTERVAL : CHECK_INTERVAL;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function formatTimeLeft(seconds: number): string {
  if (seconds < 60) return 'less than a minute left';
  const min = Math.round(seconds / 60);
  if (min < 60) return `about ${min} min left`;
  const h = Math.floor(min / 60);
  return `about ${h} h ${min % 60} min left`;
}

/** 0–100, or null while the size of the download is not known yet. */
export function progressPercent(s: UpdateStatus): number | null {
  return s.total ? Math.min(100, Math.floor(((s.received ?? 0) / s.total) * 100)) : null;
}

export function progressText(s: UpdateStatus): string {
  if (s.retrying) return 'Connection lost. Trying again, nothing is lost…';
  if (!s.total) return 'Working out what changed…';
  const received = s.received ?? 0;
  if (received >= s.total) return 'Checking the download…';
  const parts = [`${formatSize(received)} of ${formatSize(s.total)}`];
  if (s.bytesPerSecond) parts.push(`${formatSize(s.bytesPerSecond)}/s`, formatTimeLeft((s.total - received) / s.bytesPerSecond));
  return parts.join(' · ');
}

/** Whether the floating notice is shown. "Later" hides a version until restart, but not a finished download. */
export function noticeVisible(s: UpdateStatus, hidden: string | null): boolean {
  if (s.phase !== 'available' && s.phase !== 'downloading' && s.phase !== 'ready') return false;
  return hidden !== noticeKey(s);
}
export const noticeKey = (s: UpdateStatus) => `${s.version}:${s.phase === 'ready' ? 'ready' : 'offer'}`;
