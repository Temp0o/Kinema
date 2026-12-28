/**
 * electron-updater, adapted for Kinema. Loaded only when this copy can update itself.
 *
 * electron-updater keeps doing the release metadata parsing, the download cache, the publisher
 * check and running the installer. Two parts are replaced:
 *
 * - Choosing the release. The stock GitHub provider only looks for releases with the same
 *   prerelease name, so "0.2.0-preview.3" would never be offered the stable "0.2.0".
 * - Downloading. Its transfers cannot resume, have no stall timeout under Electron's network stack,
 *   and fall back from a small differential download to the full installer on any network error.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { net } from 'electron';
import { CancellationToken, NsisUpdater, type ResolvedUpdateFileInfo } from 'electron-updater';
import { computeOperations, OperationKind } from 'electron-updater/out/differentialDownloader/downloadPlanBuilder';
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider';
import { parseUpdateInfo } from 'electron-updater/out/providers/Provider';
import { downloadResumable, planDownloadSize, UpdateDownloadError, withRetries, type OpenRange, type PlanOp } from './resumableDownload';
import { compareVersions, newerTags, tagsFromFeed } from './updatePolicy';

export const REPO = { owner: 'Temp0o', repo: 'Kinema' };

/**
 * electron-builder names the update file after the version's prerelease part only for the "generic"
 * provider (app-builder-lib PublishManager.getResolvedPublishConfig). For GitHub releases it is
 * always latest.yml on Windows, for previews too.
 */
const CHANNEL_FILE = 'latest.yml';
const CHECK_TIMEOUT = 120_000;

const log = {
  info: (m: unknown) => console.info('[updater]', m),
  warn: (m: unknown) => console.warn('[updater]', m),
  error: (m: unknown) => console.warn('[updater]', m),
};

interface BlockMapFile {
  name: string;
  offset: number;
  checksums: string[];
  sizes: number[];
}
interface BlockMap {
  version: string;
  files: BlockMapFile[];
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

type ProviderArgs = ConstructorParameters<typeof GitHubProvider>;

class ReleaseProvider extends GitHubProvider {
  private readonly current: string;

  constructor(...args: ProviderArgs) {
    super(...args);
    this.current = args[1].currentVersion.version;
  }

  /** electron-updater adds a persistent random user id to every request; Kinema sends none. */
  override setRequestHeaders() {
    super.setRequestHeaders(null);
  }

  override async getLatestVersion() {
    // The stock timeout relies on a "socket" event that Electron's net.request never emits.
    const token = new CancellationToken();
    const timer = setTimeout(() => token.cancel(), CHECK_TIMEOUT);
    try {
      const releases = `/${REPO.owner}/${REPO.repo}/releases`;
      const feed = (await this.httpRequest(new URL(`${releases}.atom`, this.baseUrl), { accept: 'application/atom+xml, application/xml, */*' }, token)) ?? '';
      const tags = newerTags(this.current, tagsFromFeed(feed));
      let missing: unknown = null;
      // A release whose build is unfinished or failed has no update file: try the next one down.
      for (const tag of tags.slice(0, 3)) {
        const url = new URL(`${releases}/download/${encodeURIComponent(tag)}/${CHANNEL_FILE}`, this.baseUrl);
        let raw: string | null;
        try {
          raw = await this.httpRequest(url, { accept: '*/*' }, token);
        } catch (e) {
          if ((e as { statusCode?: number }).statusCode !== 404) throw e;
          missing ??= Object.assign(new Error(`${CHANNEL_FILE} missing in ${tag}`), { code: 'CHANNEL_FILE_NOT_FOUND' });
          continue;
        }
        const info = parseUpdateInfo(raw, CHANNEL_FILE, url);
        if (compareVersions(String(info?.version), this.current) === 1) return { ...info, tag };
      }
      if (missing) throw missing;
      return { version: this.current, tag: '', files: [], path: '', sha512: '', releaseDate: '' };
    } catch (e) {
      if (token.cancelled) throw Object.assign(new Error('Update check timed out'), { code: 'TIMEOUT' });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface DownloadProgress {
  received: number;
  total: number;
  retrying: boolean;
}

export class KinemaUpdater extends NsisUpdater {
  private abort: AbortController | null = null;
  private progress: (p: DownloadProgress) => void = () => {};

  /** `testFeed` (unpackaged builds only, see updatePolicy.testFeed) replaces https://github.com. */
  constructor(private readonly testFeed: string | null) {
    super();
    this.logger = log;
    this.autoDownload = false;
    this.autoInstallOnAppQuit = false; // electron/updater.ts installs on quit, after the save handshake
    this.allowDowngrade = false;
    this.disableWebInstaller = true;
    if (testFeed) {
      this.forceDevUpdateConfig = true;
      this.updateConfigPath = process.env.KINEMA_UPDATE_TEST_CONFIG ?? '';
    }
    this.setFeedURL({
      provider: 'custom',
      ...REPO,
      ...(testFeed ? { protocol: 'http', host: new URL(testFeed).host } : {}),
      updateProvider: ReleaseProvider as never,
    });
  }

  async download(onProgress: (p: DownloadProgress) => void): Promise<void> {
    this.abort = new AbortController();
    this.progress = onProgress;
    try {
      await this.downloadUpdate();
    } finally {
      this.abort = null;
      this.progress = () => {};
    }
  }

  cancelDownload() {
    this.abort?.abort();
  }

  /**
   * Called by NsisUpdater to produce the new installer at `installerPath`; false = done. Never
   * returns true, which would start electron-updater's own full download.
   */
  protected override async differentialDownloadInstaller(
    fileInfo: ResolvedUpdateFileInfo,
    options: Parameters<NsisUpdater['differentialDownloadInstaller']>[1],
    installerPath: string,
    provider: Parameters<NsisUpdater['differentialDownloadInstaller']>[3],
    oldInstallerName: string,
  ): Promise<boolean> {
    const signal = this.abort?.signal ?? new AbortController().signal;
    const { sha512, size } = fileInfo.info;
    if (!sha512 || !size) throw new UpdateDownloadError('PLAN', 'The update file has no checksum or size');

    const cacheDir = this.downloadedUpdateHelper!.cacheDir;
    const oldFile = path.join(cacheDir, oldInstallerName);
    const partDir = path.join(cacheDir, 'partial');
    // Named after the content, so a partial file can only ever be continued with the same installer.
    const partName = `${createHash('sha256').update(sha512).digest('hex').slice(0, 24)}.part`;
    const partFile = path.join(partDir, partName);
    await fs.mkdir(partDir, { recursive: true });
    for (const f of await fs.readdir(partDir)) if (f !== partName) await fs.rm(path.join(partDir, f), { force: true, recursive: true });

    const full: PlanOp[] = [{ kind: 'download', start: 0, end: size }];
    const run = (plan: PlanOp[]) =>
      downloadResumable({ size, sha512, plan, partFile, oldFile, signal, openRange: this.rangeOpener(fileInfo.url), onProgress: (p) => this.progress(p) });

    const newVersion = options.updateInfoAndProvider.info.version;
    const [oldMapUrl, newMapUrl] = await provider.getBlockMapFiles(fileInfo.url, this.currentVersion.version, newVersion);
    const plan = await this.planDifferential(oldFile, size, oldMapUrl, newMapUrl, signal);
    log.info(plan ? `Differential download: ${planDownloadSize(plan)} of ${size} bytes` : `Full download: ${size} bytes`);
    try {
      await run(plan ?? full);
    } catch (e) {
      if (!plan || !(e instanceof UpdateDownloadError) || (e.code !== 'CHECKSUM' && e.code !== 'PLAN')) throw e;
      log.warn(`Differential download failed (${e.message}); downloading the full installer`);
      await fs.rm(partFile, { force: true });
      await run(full);
    }
    await fs.rename(partFile, installerPath);
    return false;
  }

  /** null when the changed parts cannot be worked out. Network failures are thrown, not treated as null. */
  private async planDifferential(oldFile: string, size: number, oldMapUrl: URL, newMapUrl: URL, signal: AbortSignal): Promise<PlanOp[] | null> {
    try {
      // The installer keeps a copy of itself here (nsis/include/installer.nsh).
      const oldSize = (await fs.stat(oldFile)).size;
      const newMap = await this.fetchBlockMap(newMapUrl, signal);
      const oldMap = await this.fetchBlockMap(oldMapUrl, signal);
      const sum = (m: BlockMap) => m.files[0].sizes.reduce((a, b) => a + b, 0);
      if (sum(oldMap) !== oldSize || sum(newMap) !== size) throw new Error('block maps do not match the files');
      return computeOperations(oldMap as never, newMap as never, log).map((op) => ({
        kind: op.kind === OperationKind.COPY ? 'copy' : 'download',
        start: op.start,
        end: op.end,
      }));
    } catch (e) {
      if (e instanceof UpdateDownloadError) throw e;
      log.info(`No differential download: ${(e as Error).message}`);
      return null;
    }
  }

  private async fetchBlockMap(url: URL, signal: AbortSignal): Promise<BlockMap> {
    const data = await withRetries(
      async (s, alive) => {
        const { body } = await this.request(url.href, null, s);
        const chunks: Uint8Array[] = [];
        for await (const c of body) {
          alive();
          chunks.push(c);
        }
        return Buffer.concat(chunks);
      },
      { signal, onRetry: () => this.progress({ received: 0, total: 0, retrying: true }) },
    );
    return JSON.parse(gunzipSync(data, { maxOutputLength: 64 << 20 }).toString()) as BlockMap;
  }

  /** Remembers where GitHub redirects to, and asks again after any failure (its signed links expire). */
  private rangeOpener(url: URL): OpenRange {
    let resolved: string | null = null;
    return async (start, end, signal) => {
      const from = resolved ?? url.href;
      resolved = null;
      const res = await this.request(from, { start, end }, signal);
      const body = (async function* () {
        yield* res.body;
        resolved = res.url;
      })();
      return { offset: res.offset, body };
    };
  }

  private request(url: string, range: { start: number; end: number } | null, signal: AbortSignal): Promise<{ url: string; offset: number; body: AsyncIterable<Uint8Array> }> {
    return new Promise((resolve, reject) => {
      const req = net.request({ url, session: this.netSession, redirect: 'manual', cache: 'no-store' });
      req.setHeader('Accept', '*/*');
      req.setHeader('Accept-Encoding', 'identity');
      if (range) req.setHeader('Range', `bytes=${range.start}-${range.end - 1}`);
      let finalUrl = url;
      let fail: (e: Error) => void = reject;
      const onAbort = () => {
        req.abort();
        fail(new Error('Connection timed out or cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('redirect', (_status, _method, to) => {
        if (!this.testFeed && !to.startsWith('https://')) return onAbort();
        finalUrl = to;
        req.followRedirect();
      });
      req.on('error', (e) => fail(e));
      req.on('response', (res) => {
        const contentRange = /^bytes (\d+)-/.exec(String(res.headers['content-range'] ?? ''));
        const ok = res.statusCode === 200 || (res.statusCode === 206 && !!range && !!contentRange);
        if (!ok) {
          req.abort();
          return reject(new HttpStatusError(res.statusCode));
        }
        const stream = res as unknown as NodeJS.ReadableStream & { destroy(e?: Error): void };
        fail = (e) => stream.destroy(e);
        res.on('aborted', () => fail(new Error('Connection dropped')));
        resolve({ url: finalUrl, offset: contentRange ? Number(contentRange[1]) : 0, body: stream as AsyncIterable<Uint8Array> });
      });
      if (signal.aborted) return onAbort();
      req.end();
    });
  }
}
