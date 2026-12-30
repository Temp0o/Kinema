// Storage safety in the real Electron app:
//  1. closing with work that cannot be saved asks first; "Keep open" keeps it, a later save works
//  2. damaged project, metadata and library files are kept, recovered from and reported
//  3. an unusable data folder still gives a window
//  4. canvas form controls are light; Escape leaves Preview after a preview-bar button was used
// Run: npm run build && xvfb-run -a node tests/electron/qa-data.mjs
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const temp = (p) => mkdtempSync(path.join(tmpdir(), p));
const results = [];
const errors = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };
const dataDir = temp('kinema-qd-');
const userData = temp('kinema-qdu-');
let app, w;
async function launch(data = dataDir, user = userData) {
  app = await electron.launch({
    executablePath: require('electron'),
    args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${user}`],
    env: { ...process.env, KINEMA_DATA_DIR: data, VITE_DEV_SERVER_URL: '', KINEMA_NO_TOUR: '1' },
  });
  w = await app.firstWindow({ timeout: 15000 });
  w.on('pageerror', (e) => errors.push(e.message));
}
const closeWindow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()).catch(() => {});
const toastText = () => w.locator('[data-sonner-toast]').allInnerTexts().then((t) => t.join(' | '));
const seen = (text) => w.locator('[data-sonner-toast]', { hasText: text }).first().waitFor({ timeout: 6000 }).then(() => true, () => false);

try {
  // ── 1. a save that fails while closing ──
  await launch();
  await w.getByTestId('new-project').click();
  await w.getByRole('button', { name: /^create/i }).first().click();
  await w.waitForSelector('.kc-root [data-kroot]');
  await w.waitForTimeout(1600);
  const id = readdirSync(path.join(dataDir, 'Projects'))[0];
  const file = path.join(dataDir, 'Projects', id, 'project.json');
  const good = readFileSync(file, 'utf8');
  rmSync(file);
  mkdirSync(file); // the save now fails, also for root
  await app.evaluate(({ dialog }) => {
    globalThis.asked = [];
    globalThis.answer = 0; // the default button: keep the app open
    dialog.showMessageBox = async (_w, o) => (globalThis.asked.push(o), { response: globalThis.answer });
  });
  const frame = await w.locator('.kc-root').boundingBox();
  await w.keyboard.press('t');
  await w.mouse.click(frame.x + 60, frame.y + 60);
  await w.keyboard.type('Unsaved work');
  await w.keyboard.press('Escape');
  await closeWindow();
  await w.waitForTimeout(1500);
  const asked = await app.evaluate(() => globalThis.asked);
  check('a failed save asks before closing', asked.length === 1 && asked[0].buttons[asked[0].defaultId] === 'Keep Kinema open', JSON.stringify(asked[0]?.buttons));
  check('"keep open" keeps the window and the work', !w.isClosed() && (await w.locator('.kc-root').innerText()).includes('Unsaved work'));

  // ── 4. canvas and preview (same session) ──
  const scheme = await w.evaluate(() => getComputedStyle(document.querySelector('.kc-root')).colorScheme);
  check('canvas form controls use the light scheme', scheme === 'light', scheme);
  await w.keyboard.press('Alt+3');
  await w.locator('.k-preview').waitFor();
  await w.locator('.k-preview').getByRole('button', { name: /mobile/i }).or(w.locator('.k-preview [aria-label*="Mobile" i]')).first().click();
  await w.keyboard.press('Escape');
  check('Escape leaves Preview after using its toolbar', await w.locator('.k-preview').waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false));

  rmSync(file, { recursive: true });
  writeFileSync(file, good);
  const closed = app.waitForEvent('close', { timeout: 15000 }).then(() => true, () => false);
  await closeWindow();
  check('once saving works, closing saves and quits', (await closed) && readFileSync(file, 'utf8').includes('Unsaved work'));

  // ── 2. damaged files ──
  const dir = path.dirname(file);
  writeFileSync(path.join(dir, 'meta.json'), '{"id":');
  writeFileSync(file, '{}'); // parses, but is no project; the backup is good
  mkdirSync(path.join(dataDir, 'Library'), { recursive: true });
  writeFileSync(path.join(dataDir, 'Library', 'library.json'), '{"items":[');
  await launch();
  const card = w.locator('.k-pcard:not(.k-pcard--skeleton)').first();
  check('a project with damaged metadata is still listed', await card.waitFor({ timeout: 8000 }).then(() => true, () => false));
  await card.click();
  await w.waitForSelector('.kc-root [data-kroot]', { timeout: 10000 }).catch(() => {});
  check('an unusable project.json is replaced by the backup', await w.locator('.kc-root').count() === 1);
  check('…and the person is told', await seen('restored from its previous save'), await toastText());
  check('…with copies of the damaged files kept', readdirSync(dir).filter((f) => f.includes('.damaged-')).length >= 2, readdirSync(dir).join(' '));
  await w.keyboard.press('Control+k');
  await w.keyboard.type('Open My library');
  await w.waitForTimeout(300);
  await w.keyboard.press('Enter');
  check('"Open My library" shows it', await w.locator('.k-lib[data-view="mine"]').waitFor({ timeout: 3000 }).then(() => true, () => false));
  check('a damaged library is reported', await seen('library file is damaged'), await toastText());
  check('…and kept', readdirSync(path.join(dataDir, 'Library')).some((f) => f.startsWith('library.json.damaged-')));
  await app.close();

  // ── 3. unusable data folder ──
  const blocker = path.join(temp('kinema-qdb-'), 'not-a-folder');
  writeFileSync(blocker, 'x');
  await launch(blocker, temp('kinema-qdu2-')).then(
    async () => check('a window opens even when the data folder cannot be used', existsSync(blocker) && (await app.windows()).length === 1),
    (e) => check('a window opens even when the data folder cannot be used', false, e.message.split('\n')[0]),
  );
  app.process().kill(); // a native message box is up

  check('no renderer errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
  check('script ran to the end', false, err.stack);
  app?.process().kill();
}
process.exit(results.every(Boolean) ? 0 : 1);
