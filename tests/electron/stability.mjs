// Nothing but "All projects" may take the user out of the editor (real Electron app):
//  1. AI output with links, forms, <base>, meta refresh, scripts, frames and obsolete tags lands on the
//     canvas, renders, and none of it navigates, reloads or opens the browser (click, ctrl, middle, Enter)
//  2. dropping links/files on the window, reload keys and mouse "back" keep the editor
//  3. a reload or a renderer crash returns to the open project and page, with the last edits; a
//     project that crashes again right away is not reopened in a loop
//  4. a normal launch still starts on the projects screen
// Run: npm run build && xvfb-run -a node tests/electron/stability.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const MOCK_PORT = process.env.MOCK_PORT ?? '11531';
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const dirs = { data: mkdtempSync(path.join(tmpdir(), 'kinema-st-')), user: mkdtempSync(path.join(tmpdir(), 'kinema-stu-')) };
const results = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = spawn(process.execPath, [fileURLToPath(new URL('../mock-ollama/server.mjs', import.meta.url)), MOCK_PORT], { stdio: 'ignore' });
process.on('exit', () => mock.kill());

const errors = [];
let app, w;
async function launch() {
  app = await electron.launch({
    executablePath: require('electron'),
    args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${dirs.user}`],
    env: { ...process.env, KINEMA_DATA_DIR: dirs.data, VITE_DEV_SERVER_URL: '', KINEMA_NO_TOUR: '1' },
  });
  w = await app.firstWindow();
  w.on('pageerror', (e) => errors.push(e.message));
  // Record everything that would leave the editor instead of doing it.
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.left = [];
    shell.openExternal = async (u) => void globalThis.left.push(`browser ${u}`);
    BrowserWindow.getAllWindows()[0].webContents.on('did-start-navigation', (d) => {
      if (d.isMainFrame && !d.isSameDocument) globalThis.left.push(`navigate ${d.url.split('/').pop()}`);
    });
  });
}
const left = () => app.evaluate(() => globalThis.left.splice(0));
// The page is driven through the main process: Playwright loses track of a page whose renderer crashed.
const js = (code) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(c), code).catch(() => null);
const until = async (code, ms = 12000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await js(code)) return true;
  return false;
};
const inEditor = () => js(`window.__alive === 1 && !!document.querySelector('.k-editor') && !document.querySelector('[role="alert"]')`);
const rect = (text) => w.evaluate((t) => {
  const el = [...document.querySelectorAll('.kc-root *')].reverse().find((e) => e.textContent.trim() === t);
  const r = el?.getBoundingClientRect();
  return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}, text);

await launch();
await w.getByTestId('new-project').click();
await w.waitForTimeout(300);
await w.getByRole('button', { name: /^create/i }).first().click();
await w.waitForSelector('.kc-root [data-kroot]');
await w.evaluate(() => { window.__alive = 1; });

// ── 1. hostile AI page ──
const tid = (id) => w.locator(`[data-testid="${id}"]`);
await w.locator('[data-tour="ai"]').click();
await tid('ai-settings').click();
const url = w.locator('[data-testid="ai-settings-panel"] input').first();
await url.fill(MOCK);
await url.press('Enter');
await w.waitForSelector('[data-testid="ai-status"][data-status="connected"]', { timeout: 10000 });
await w.keyboard.press('Escape');
await tid('ai-mode-page').click();
await tid('ai-prompt').fill('__hostile__ page');
await tid('ai-prompt').press('Control+Enter');
const live = await w.waitForFunction(() => {
  const el = [...(document.querySelector('.k-ai-preview__host')?.shadowRoot?.querySelectorAll('a') ?? [])].find((e) => e.textContent === 'external link');
  const r = el?.getBoundingClientRect();
  return r?.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
}, null, { timeout: 20000 }).then((h) => h.jsonValue());
await w.mouse.click(live.x, live.y);
await w.mouse.click(live.x, live.y, { button: 'middle' });
await sleep(200);
let out = await left();
check('links in the streaming AI preview go nowhere', out.length === 0, out.join(', '));
check('AI page is applied', await until(`!!document.querySelector('[data-testid="ai-applied"]')`, 30000));
await sleep(600);
check('AI page with odd markup is drawn', (await inEditor()) && !!(await rect('odd')), (await js(`document.querySelector('[role="alert"]')?.textContent.slice(0, 120)`)) ?? '');

for (const text of ['external link', 'home link', 'empty link', 'hash link', 'Block link', 'Submit form']) {
  for (const [mod, button] of [[null, 'left'], ['Control', 'left'], ['Shift', 'left'], [null, 'middle']]) {
    const p = await rect(text);
    if (!p) { check(`“${text}” is on the canvas`, false); break; }
    if (mod) await w.keyboard.down(mod);
    await w.mouse.click(p.x, p.y, { button });
    if (mod) await w.keyboard.up(mod);
  }
  const p = await rect(text);
  if (p) await w.mouse.dblclick(p.x, p.y);
  await w.keyboard.press('Escape');
  await sleep(150);
  out = await left();
  check(`canvas “${text}”: click / ctrl / shift / middle / double click stay in the editor`, out.length === 0 && (await inEditor()), out.join(', '));
}
await w.evaluate(() => { const a = document.querySelector('.kc-root a[href]'); a.focus(); a.click(); document.querySelector('.kc-root svg rect').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
await sleep(150);
out = await left();
check('keyboard-activated and SVG links stay in the editor', out.length === 0 && (await inEditor()), out.join(', '));

// ── 2. keys, mouse back, drops, undo/redo across the generation ──
const cdp = await w.context().newCDPSession(w);
for (const k of ['Control+r', 'Control+Shift+r', 'F5', 'Alt+ArrowLeft']) await w.keyboard.press(k);
for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: 600, y: 400, button: 'back', clickCount: 1 });
for (const data of [{ items: [{ mimeType: 'text/uri-list', data: 'https://example.com/' }], dragOperationsMask: 1 }, { items: [], files: [path.resolve('index.html')], dragOperationsMask: 1 }]) {
  for (const [x, y] of [[700, 15], [40, 200], [700, 400]]) for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x, y, data });
}
for (let i = 0; i < 6; i++) await w.keyboard.press('Control+z');
for (let i = 0; i < 6; i++) await w.keyboard.press('Control+Shift+z');
await sleep(400);
out = await left();
check('reload keys, mouse back, drops and undo/redo keep the editor', out.length === 0 && (await inEditor()), out.join(', '));

// ── 3. reload and crash ──
const pageLabel = `document.querySelector('.kc-frame-label span')?.textContent`;
await w.locator('[aria-label="Add page"]').first().click();
await sleep(500);
await w.keyboard.press('Escape');
const label = await js(pageLabel);
const drawText = async (text) => {
  const f = await js(`(() => { const r = document.querySelector('.kc-root').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
  await w.keyboard.press('t');
  await w.mouse.click(f.x + 60, f.y + 60);
  await w.keyboard.type(text);
  await w.keyboard.press('Escape');
};
await drawText('Before reload');
await js(`window.kinemaNative.send('window:reload')`); // well before the autosave delay
check('a reload returns to the open project with the last edit', await until(`window.__alive !== 1 && /Before reload/.test(document.querySelector('.kc-root')?.textContent ?? '')`));
check('…on the same page', (await js(pageLabel)) === label, `(${await js(pageLabel)})`);

await sleep(10500); // healthy again
const crash = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
await js(`window.__alive = 1`);
await crash();
check('a renderer crash returns to the open project', await until(`window.__alive !== 1 && /Before reload/.test(document.querySelector('.kc-root')?.textContent ?? '')`));
await js(`window.__alive = 1`);
await crash();
check('crashing again right after that goes to the projects screen instead of looping', await until(`window.__alive !== 1 && !!document.querySelector('.k-home')`));

// ── 4. normal launch ──
await js(`document.querySelector('.k-pcard')?.click()`);
await until(`!!document.querySelector('.k-editor')`, 4000);
await app.close();
await launch();
await w.waitForSelector('.k-home', { timeout: 10000 }).catch(() => {});
await sleep(1200);
check('a normal launch starts on the projects screen', await js(`!!document.querySelector('.k-home') && !document.querySelector('.k-editor')`));
await app.close();

check('no renderer errors', errors.length === 0, errors.slice(0, 3).join(' | '));
process.exit(results.every(Boolean) ? 0 : 1);
