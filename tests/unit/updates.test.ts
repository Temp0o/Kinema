// @vitest-environment node
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { compareVersions, describeUpdateError, newerTags, tagsFromFeed, testFeed, unsupportedReason } from '../../electron/updatePolicy';
import { downloadResumable, type OpenRange, type PlanOp } from '../../electron/resumableDownload';
import { CHECK_INTERVAL, FIRST_CHECK_DELAY, formatTimeLeft, nextCheckDelay, noticeKey, noticeVisible, progressPercent, progressText, RETRY_INTERVAL } from '../../src/features/updates/updateLogic';

describe('update policy', () => {
  it('orders versions like semver', () => {
    const sorted = ['0.1.0-alpha.5', '0.2.0-preview.2', '0.2.0-preview.10', '0.2.0-preview.10.1', '0.2.0', '0.10.0'];
    for (let i = 1; i < sorted.length; i++) {
      expect(compareVersions(sorted[i - 1], `v${sorted[i]}`)).toBe(-1);
      expect(compareVersions(sorted[i], sorted[i - 1])).toBe(1);
    }
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('nightly', '1.2.3')).toBeNull();
  });

  it('offers later previews and the stable release to preview builds, only stable ones to stable builds', () => {
    const tags = ['v0.2.0-preview.4', 'v0.3.0-preview.1', 'v0.2.0', 'v0.2.0-preview.2', 'nightly'];
    expect(newerTags('0.2.0-preview.3', tags)).toEqual(['v0.3.0-preview.1', 'v0.2.0', 'v0.2.0-preview.4']);
    expect(newerTags('0.2.0-preview.3', ['v0.2.0'])).toEqual(['v0.2.0']);
    expect(newerTags('0.2.0-preview.3', ['v0.2.0-preview.3'])).toEqual([]);
    expect(newerTags('0.2.0', [...tags, 'v0.2.1'])).toEqual(['v0.2.1']);
  });

  it('reads tags from the feed but not from release notes', () => {
    const xml = `<feed><link rel="alternate" type="text/html" href="https://github.com/Temp0o/Kinema/releases"/>
      <entry><link rel="alternate" type="text/html" href="https://github.com/Temp0o/Kinema/releases/tag/v0.2.0-preview.4"/>
      <content type="html">&lt;a href=&quot;https://github.com/Temp0o/Kinema/releases/tag/v9.9.9&quot;&gt;</content></entry></feed>`;
    expect(tagsFromFeed(xml)).toEqual(['v0.2.0-preview.4']);
  });

  it('only lets the installed Windows app update itself', () => {
    const installed = { platform: 'win32', isPackaged: true, env: {}, hasUninstaller: true };
    expect(unsupportedReason(installed)).toBeNull();
    expect(unsupportedReason({ ...installed, isPackaged: false })).toBe('dev');
    expect(unsupportedReason({ ...installed, platform: 'darwin' })).toBe('os');
    expect(unsupportedReason({ ...installed, platform: 'linux' })).toBe('os');
    expect(unsupportedReason({ ...installed, env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Kinema.exe' } })).toBe('portable');
    expect(unsupportedReason({ ...installed, hasUninstaller: false })).toBe('not-installed');
  });

  it('accepts a test server only on loopback and never in a packaged app', () => {
    expect(testFeed(false, 'http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(testFeed(true, 'http://127.0.0.1:8080')).toBeNull();
    expect(testFeed(false, 'http://127.0.0.1:8080@evil.example')).toBeNull();
    expect(testFeed(false, 'https://evil.example')).toBeNull();
  });

  it('words errors for people', () => {
    expect(describeUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toMatch(/internet connection/);
    expect(describeUpdateError(Object.assign(new Error('x'), { code: 'CHECKSUM' }))).toMatch(/discarded/);
    expect(describeUpdateError(Object.assign(new Error('No connection: net::x'), { code: 'NETWORK' }))).toMatch(/continue/);
    expect(describeUpdateError(Object.assign(new Error('x'), { code: 'ENOSPC' }))).toMatch(/disk space/);
    expect(describeUpdateError(null)).toMatch(/went wrong/);
  });
});

describe('resumable download', () => {
  const file = randomBytes(300_000);
  const sha512 = createHash('sha512').update(file).digest('base64');
  let dir: string;
  let partFile: string;
  let served: number;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'kinema-update-'));
    partFile = path.join(dir, 'x.part');
    served = 0;
  });

  /** Serves `file` in 10 kB chunks; `limits` = bytes to send before each successive connection drops. */
  const server = (limits: number[] = [], ignoreRange = false): OpenRange => async (start, end, signal) => {
    const limit = limits.length ? limits.shift()! : Infinity;
    if (limit === 0) throw new Error('net::ERR_CONNECTION_RESET');
    const offset = ignoreRange ? 0 : start;
    return {
      offset,
      body: (async function* () {
        let sent = 0;
        for (let i = offset; i < (ignoreRange ? file.length : end); i += 10_000) {
          if (sent >= limit) throw new Error('dropped');
          if (signal.aborted) throw new Error('aborted');
          const chunk = file.subarray(i, Math.min(i + 10_000, ignoreRange ? file.length : end));
          sent += chunk.length;
          served += chunk.length;
          yield chunk;
        }
      })(),
    };
  };
  const full: PlanOp[] = [{ kind: 'download', start: 0, end: file.length }];
  const base = () => ({ size: file.length, sha512, plan: full, partFile, signal: new AbortController().signal, retryDelays: [1, 1, 1] });
  const result = async () => (await fs.readFile(partFile)).equals(file);

  it('continues after dropped connections without downloading anything twice', async () => {
    const seen: boolean[] = [];
    await downloadResumable({ ...base(), openRange: server([50_000, 0, 0, 120_000, 0, 0]), onProgress: (p) => seen.push(p.retrying) });
    expect(await result()).toBe(true);
    expect(served).toBe(file.length);
    expect(seen).toContain(true);
    expect(seen.at(-1)).toBe(false);
  });

  it('gives up after repeated failures, keeps the partial file and resumes from it later', async () => {
    await expect(downloadResumable({ ...base(), openRange: server([100_000, 0, 0, 0, 0]) })).rejects.toMatchObject({ code: 'NETWORK' });
    expect((await fs.stat(partFile)).size).toBe(100_000);
    const first: number[] = [];
    await downloadResumable({ ...base(), openRange: server(), onProgress: (p) => first.push(p.received) });
    expect(first[0]).toBe(100_000);
    expect(served).toBe(file.length);
    expect(await result()).toBe(true);
  });

  it('abandons a stalled connection and retries', async () => {
    let calls = 0;
    const ok = server();
    const openRange: OpenRange = (s, e, signal) => (calls++ ? ok(s, e, signal) : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stalled')))));
    await downloadResumable({ ...base(), openRange, stallMs: 20 });
    expect(calls).toBe(2);
    expect(await result()).toBe(true);
  });

  it('downloads only the changed parts, copying the rest from the old installer', async () => {
    const oldFile = path.join(dir, 'installer.exe');
    await fs.writeFile(oldFile, Buffer.concat([randomBytes(500), file.subarray(0, 100_000), file.subarray(130_000)]));
    const plan: PlanOp[] = [
      { kind: 'copy', start: 500, end: 100_500 },
      { kind: 'download', start: 100_000, end: 130_000 },
      { kind: 'copy', start: 100_500, end: 270_500 },
    ];
    let total = 0;
    await downloadResumable({ ...base(), plan, oldFile, openRange: server([10_000]), onProgress: (p) => (total = p.total) });
    expect(await result()).toBe(true);
    expect(served).toBe(30_000);
    expect(total).toBe(30_000);
  });

  it('can be cancelled and keeps what it has', async () => {
    const ctrl = new AbortController();
    await expect(
      downloadResumable({ ...base(), signal: ctrl.signal, openRange: server(), onProgress: (p) => p.received >= 50_000 && ctrl.abort() }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    const { size } = await fs.stat(partFile);
    expect(size).toBeGreaterThanOrEqual(50_000);
    expect(size).toBeLessThan(file.length);
  });

  it('copes with a server that ignores ranges', async () => {
    await downloadResumable({ ...base(), openRange: server([100_000], true) });
    expect(await result()).toBe(true);
  });

  it('rejects and deletes a file with the wrong checksum', async () => {
    await expect(downloadResumable({ ...base(), sha512: 'nope', openRange: server() })).rejects.toMatchObject({ code: 'CHECKSUM' });
    expect(existsSync(partFile)).toBe(false);
  });

  it('does not retry when the file does not exist', async () => {
    let calls = 0;
    const openRange: OpenRange = async () => {
      calls++;
      throw Object.assign(new Error('HTTP 404'), { status: 404 });
    };
    await expect(downloadResumable({ ...base(), openRange })).rejects.toThrow('404');
    expect(calls).toBe(1);
  });

  it('refuses a plan that does not add up to the file', async () => {
    await expect(downloadResumable({ ...base(), plan: [{ kind: 'download', start: 0, end: 10 }], openRange: server() })).rejects.toMatchObject({ code: 'PLAN' });
  });
});

describe('update UI logic', () => {
  it('schedules checks', () => {
    expect(nextCheckDelay(null)).toBe(FIRST_CHECK_DELAY);
    expect(nextCheckDelay({ outcome: 'current' })).toBe(CHECK_INTERVAL);
    expect(nextCheckDelay({ outcome: 'error', message: '' })).toBe(RETRY_INTERVAL);
  });

  it('describes progress', () => {
    const s = { phase: 'downloading' as const, version: '1.0.0' };
    expect(progressPercent(s)).toBeNull();
    expect(progressText(s)).toMatch(/what changed/);
    expect(progressPercent({ ...s, received: 1 << 20, total: 4 << 20 })).toBe(25);
    expect(progressText({ ...s, received: 1 << 20, total: 4 << 20, bytesPerSecond: 16 * 1024 })).toBe('1.0 MB of 4.0 MB · 16 KB/s · about 3 min left');
    expect(progressText({ ...s, received: 5, total: 10, retrying: true })).toMatch(/Trying again/);
    expect(formatTimeLeft(2 * 3600 + 300)).toBe('about 2 h 5 min left');
  });

  it('hides a dismissed offer but still announces the finished download', () => {
    const offer = { phase: 'available' as const, version: '1.0.0' };
    expect(noticeVisible({ phase: 'idle' }, null)).toBe(false);
    expect(noticeVisible(offer, null)).toBe(true);
    const hidden = noticeKey(offer);
    expect(noticeVisible(offer, hidden)).toBe(false);
    expect(noticeVisible({ ...offer, phase: 'downloading' }, hidden)).toBe(false);
    expect(noticeVisible({ ...offer, phase: 'ready' }, hidden)).toBe(true);
    expect(noticeVisible({ ...offer, version: '1.0.1' }, hidden)).toBe(true);
  });
});
