/**
 * Pure (Electron-free) decisions of the updater: which copies can update themselves,
 * which release is newer, and how status messages are worded. Unit-tested.
 */
import type { UpdateUnsupportedReason } from '../src/platform/types';

export interface InstallFacts {
  platform: string;
  isPackaged: boolean;
  env: Record<string, string | undefined>;
  /** The NSIS uninstaller sits next to the app, i.e. it was installed by our installer. */
  hasUninstaller: boolean;
}

/** null = this copy can update itself. Only the installed Windows app can. */
export function unsupportedReason(f: InstallFacts): UpdateUnsupportedReason | null {
  if (!f.isPackaged) return 'dev';
  if (f.platform !== 'win32') return 'os';
  // Set by the portable launcher (app-builder-lib/templates/nsis/portable.nsi).
  if (f.env.PORTABLE_EXECUTABLE_FILE || f.env.PORTABLE_EXECUTABLE_DIR) return 'portable';
  if (!f.hasUninstaller) return 'not-installed';
  return null;
}

/** Test server for the updater: loopback only, and never honoured by a packaged app. */
export function testFeed(isPackaged: boolean, value: string | undefined): string | null {
  if (isPackaged || !value) return null;
  return /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value) ? value : null;
}

interface Parsed {
  main: number[];
  pre: string[];
}

function parse(version: string): Parsed | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  return m ? { main: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
}

/** Semver precedence (a leading "v" is ignored). null when either side is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.main[i] !== y.main[i]) return x.main[i] < y.main[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Release tags in GitHub's releases.atom feed (release notes are entity-escaped, so they cannot match). */
export function tagsFromFeed(xml: string): string[] {
  const tags: string[] = [];
  for (const m of xml.matchAll(/<link\b[^>]*\bhref="[^"]*\/releases\/tag\/([^"/]+)"/g)) {
    try {
      tags.push(decodeURIComponent(m[1]));
    } catch {
      /* malformed tag: skip */
    }
  }
  return tags;
}

/**
 * Tags worth offering to `current`, newest first. A preview build is offered later previews and
 * stable releases; a stable build is only offered stable releases.
 */
export function newerTags(current: string, tags: string[]): string[] {
  const onPreview = !!parse(current)?.pre.length;
  return tags
    .filter((t) => compareVersions(t, current) === 1 && (onPreview || !parse(t)!.pre.length))
    .sort((a, b) => compareVersions(b, a)!);
}

/** Short, plain wording for the user. */
export function describeUpdateError(err: unknown): string {
  const e = err as { code?: string; message?: string } | null;
  const text = `${e?.code ?? ''} ${e?.message ?? ''}`;
  if (/ENOSPC/.test(text)) return 'There is not enough free disk space for the update.';
  if (/EACCES|EPERM|EROFS/.test(text)) return 'The update could not be written to disk.';
  if (/CHECKSUM/.test(text)) return 'The downloaded file was damaged and has been discarded.';
  if (/CHANNEL_FILE_NOT_FOUND/.test(text)) return 'A newer version exists, but its update files are not available yet.';
  if (e?.code === 'NETWORK') return 'The connection was lost for too long. Try again to continue where it stopped.';
  if (/net::|TIMEOUT|timed out|ENOTFOUND|ECONN|EAI_AGAIN|ENETUNREACH|aborted|HTTP_ERROR|\bHTTP \d{3}/i.test(text)) return 'Could not reach GitHub. Check your internet connection.';
  return 'Something went wrong while updating.';
}
