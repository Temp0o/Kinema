// In-app updates against a local server that mimics GitHub Releases (feed, redirects to short-lived
// links, ranges, dropped connections). Uses the real electron-updater code and real block maps; the
// "installer" is a shell script, so installing on Windows is NOT covered. Linux only.
// Run: npm run build:web && npm run build:electron && xvfb-run -a node tests/electron/updates.mjs
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap.js');

const current = require('../../package.json').version;
const [major, minor, patch] = current.split('-')[0].split('.').map(Number);
const next = `${major}.${minor}.${patch + 1}`;
const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
};
const until = async (fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await fn()) return true;
  return false;
};

// ── Release files ──
const tmp = mkdtempSync(path.join(tmpdir(), 'kinema-updates-'));
const cache = path.join(tmp, 'cache', 'kinema-updater');
mkdirSync(cache, { recursive: true });
const argsFile = path.join(tmp, 'installer-args');
const script = Buffer.from(`#!/bin/sh\necho "$@" > '${argsFile}'\nexit 0\n`);
const common = randomBytes(6_000_000);
const oldExe = Buffer.concat([randomBytes(script.length), common]);
const newExe = Buffer.concat([script, common.subarray(0, 2_000_000), randomBytes(600_000), common.subarray(2_600_000)]);
const name = (v) => `Kinema-Setup-${v}.exe`;
const assets = new Map();
for (const [v, data] of [[current, oldExe], [next, newExe]]) {
  const file = path.join(tmp, name(v));
  writeFileSync(file, data);
  await buildBlockMap(file, 'gzip', `${file}.blockmap`);
  assets.set(`v${v}/${name(v)}`, data);
  assets.set(`v${v}/${name(v)}.blockmap`, readFileSync(`${file}.blockmap`));
}
const sha512 = createHash('sha512').update(newExe).digest('base64');
const setYml = (hash) =>
  assets.set(`v${next}/latest.yml`, Buffer.from(`version: ${next}\nfiles:\n  - url: ${name(next)}\n    sha512: ${hash}\n    size: ${newExe.length}\npath: ${name(next)}\nsha512: ${hash}\nreleaseDate: '2026-01-01T00:00:00.000Z'\n`));
setYml(sha512);

// ── Server ──
let tags = [`v${current}`];
let online = true;
let dropAfter = []; // bytes to send before cutting successive installer connections
let slow = false;
let installerBytes = 0;
const log = [];
const links = new Map();
const server = createServer((req, res) => {
  log.push({ url: req.url, headers: req.headers });
  if (!online) return req.socket.destroy();
  if (req.url === '/Temp0o/Kinema/releases.atom') {
    return res.end(`<feed>${tags.map((t) => `<entry><link rel="alternate" type="text/html" href="https://github.com/Temp0o/Kinema/releases/tag/${t}"/></entry>`).join('')}</feed>`);
  }
  const asset = /^\/Temp0o\/Kinema\/releases\/download\/(.+)$/.exec(req.url);
  if (asset) {
    if (!assets.has(asset[1])) return res.writeHead(404).end();
    const id = randomBytes(6).toString('hex');
    links.set(id, { key: asset[1], uses: 2 }); // GitHub's links expire; these do after two requests
    return res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/signed/${id}` }).end();
  }
  const link = links.get(req.url.split('/signed/')[1]);
  if (!link || link.uses-- <= 0) return res.writeHead(403).end();
  const data = assets.get(link.key);
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  const [start, end] = range ? [Number(range[1]), Number(range[2]) + 1] : [0, data.length];
  res.writeHead(range ? 206 : 200, { 'content-length': end - start, ...(range ? { 'content-range': `bytes ${start}-${end - 1}/${data.length}` } : {}) });
  const isExe = link.key.endsWith('.exe');
  const limit = isExe && dropAfter.length ? dropAfter.shift() : Infinity;
  let at = start;
  const pump = () => {
    if (res.destroyed) return;
    if (at - start >= limit) return req.socket.destroy();
    if (at >= end) return res.end();
    const chunk = data.subarray(at, Math.min(at + 32_768, end));
    at += chunk.length;
    if (isExe) installerBytes += chunk.length;
    res.write(chunk);
    setTimeout(pump, slow ? 60 : 1);
  };
  pump();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

// ── App ──
writeFileSync(path.join(tmp, 'app-update.yml'), 'provider: github\nowner: Temp0o\nrepo: Kinema\nupdaterCacheDirName: kinema-updater\n');
const dataDir = path.join(tmp, 'data');
const launch = async (feed = true) => {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(tmp, 'user')}`],
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: '', KINEMA_NO_TOUR: '1', KINEMA_DATA_DIR: dataDir, XDG_CACHE_HOME: path.join(tmp, 'cache'),
      KINEMA_UPDATE_TEST_FEED: feed ? `http://127.0.0.1:${server.address().port}` : '',
      KINEMA_UPDATE_TEST_CONFIG: path.join(tmp, 'app-update.yml'),
      no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1',
    },
  });
  const w = await app.firstWindow();
  w.on('pageerror', (e) => check(`no renderer error: ${e.message}`, false));
  await w.locator('.k-app').waitFor();
  await w.waitForTimeout(500);
  return { app, w };
};
const status = (w) => w.evaluate(() => window.kinemaNative.invoke('update:status'));
const phase = (w, p, ms) => until(async () => (await status(w)).phase === p, ms);
const openSettings = async (w) => {
  await w.keyboard.press('Control+,');
  await w.locator('.k-settings').waitFor({ timeout: 5000 });
};

// 1. Not an installed copy: only points to the Releases page.
{
  const { app, w } = await launch(false);
  check('an unpackaged copy reports that it cannot update itself', (await status(w)).reason === 'dev');
  await openSettings(w);
  check('Settings offers the Releases page instead', await w.getByRole('button', { name: 'Open Releases page' }).isVisible());
  await app.close();
}

const { app, w } = await launch();
await openSettings(w);
const manual = w.getByRole('button', { name: 'Check for updates' });
const toastText = (t) => w.locator('[data-sonner-toast]', { hasText: t }).waitFor({ timeout: 8000 }).then(() => true, () => false);

await manual.click();
check('manual check: up to date', await toastText('up to date'));
online = false;
await manual.click();
check('manual check while offline explains the problem', await toastText('Could not reach GitHub'));
check('a failed check leaves the app usable', (await status(w)).phase === 'idle');
online = true;

// The newest tag has no update file yet (its build is still running).
tags = [`v${major}.${minor}.${patch + 2}`, `v${next}`, `v${current}`];
await manual.click();
check('preview build is offered the newer stable release', (await phase(w, 'available')) && (await status(w)).version === next, JSON.stringify(await status(w)));
if (process.env.OUT) await w.locator('.k-dialog').screenshot({ path: `${process.env.OUT}/update-settings.png` });
await w.keyboard.press('Escape');
const notice = w.locator('.k-update');
check('a notice shows version and size, without downloading', (await notice.innerText()).includes(next) && /at most 5\.7 MB/.test(await notice.innerText()) && installerBytes === 0);
if (process.env.OUT) await w.screenshot({ path: `${process.env.OUT}/update-available.png` });
const ids = log.filter((r) => r.headers['x-user-staging-id']).length;
check('no user id is sent', ids === 0);

// 2. First update without the previous installer: full download, with drops, cancel and resume.
slow = true;
dropAfter = [400_000, 0];
await notice.getByRole('button', { name: 'Download' }).click();
check('retries by itself after the connection drops', await until(async () => (await status(w)).retrying));
if (process.env.OUT) await w.screenshot({ path: `${process.env.OUT}/update-retrying.png` });
check('continues after the drop', await until(async () => (await status(w)).received > 700_000));
if (process.env.OUT) await w.screenshot({ path: `${process.env.OUT}/update-downloading.png` });
await notice.getByRole('button', { name: 'Cancel' }).click();
check('cancel returns to the offer', await phase(w, 'available'));
const kept = readdirSync(path.join(cache, 'partial')).length === 1;
check('cancel keeps the partial file', kept);
slow = false;
await notice.getByRole('button', { name: 'Download' }).click();
check('full download completes', await phase(w, 'ready'));
check('nothing was downloaded twice', installerBytes < newExe.length + 200_000, `(${installerBytes} of ${newExe.length})`);
const pending = path.join(cache, 'pending', name(next));
check('the downloaded installer is byte-identical', readFileSync(pending).equals(newExe));

// 3. Restart and update goes through the save handshake.
if (process.env.OUT) await w.screenshot({ path: `${process.env.OUT}/update-ready.png` });
await w.getByRole('button', { name: /new project/i }).first().click();
await w.waitForTimeout(500);
const create = w.getByRole('button', { name: /^create/i });
if (await create.count()) await create.first().click();
await w.waitForSelector('.kc-root [data-kroot]');
await w.waitForTimeout(1500);
const saved = () => {
  const dir = path.join(dataDir, 'Projects');
  return Object.keys(JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0], 'project.json'), 'utf8')).document.nodes).length;
};
const before = saved();
chmodSync(pending, 0o755);
const box = await w.locator('.kc-root').boundingBox();
await w.keyboard.press('b');
await w.mouse.move(box.x + 60, box.y + 60);
await w.mouse.down();
await w.mouse.move(box.x + 160, box.y + 140, { steps: 4 });
await w.mouse.up();
const closed = new Promise((r) => app.on('close', r));
await w.getByRole('button', { name: 'Restart and update' }).click(); // before autosave (~1 s) runs
await closed;
check('unsaved work was saved before the restart', saved() === before + 1, `(${before} → ${saved()} layers)`);
check('installer started silently and will reopen the app', (await until(() => existsSync(argsFile))) && readFileSync(argsFile, 'utf8').trim() === '--updated /S --force-run', existsSync(argsFile) ? readFileSync(argsFile, 'utf8').trim() : '');

// 4. With the previous installer in the cache only the changed parts are downloaded.
{
  const { rmSync } = await import('node:fs');
  rmSync(path.join(cache, 'pending'), { recursive: true });
  rmSync(argsFile);
  writeFileSync(path.join(cache, 'installer.exe'), oldExe);
  installerBytes = 0;
  dropAfter = [100_000];
  const run = await launch();
  await run.w.evaluate(() => window.kinemaNative.invoke('update:check'));
  await run.w.evaluate(() => window.kinemaNative.invoke('update:download'));
  check('differential download completes despite a drop', await phase(run.w, 'ready'));
  check('only the changed parts were downloaded', installerBytes < 800_000 && readFileSync(pending).equals(newExe), `(${installerBytes} of ${newExe.length} bytes)`);
  chmodSync(pending, 0o755);
  await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  check('closing the app installs without reopening it', (await until(() => existsSync(argsFile))) && readFileSync(argsFile, 'utf8').trim() === '--updated /S', existsSync(argsFile) ? readFileSync(argsFile, 'utf8').trim() : '');
  rmSync(argsFile);

  // 5. A tampered installer is never accepted.
  rmSync(path.join(cache, 'pending'), { recursive: true });
  setYml(createHash('sha512').update('something else').digest('base64'));
  const bad = await launch();
  await bad.w.evaluate(() => window.kinemaNative.invoke('update:check'));
  await bad.w.evaluate(() => window.kinemaNative.invoke('update:download'));
  check('a file with the wrong sha512 is rejected', await until(async () => /damaged/.test((await status(bad.w)).error ?? '')));
  await bad.app.close();
  await new Promise((r) => setTimeout(r, 500));
  check('and never run', !existsSync(argsFile));
}

server.closeAllConnections();
server.close();
process.exit(results.every(Boolean) ? 0 : 1);
