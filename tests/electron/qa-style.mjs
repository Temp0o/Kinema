// Panel fields, autosave and timeline, driven through real input.
// Run: npm run build && xvfb-run -a node tests/electron/qa-style.mjs
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const DATA = mkdtempSync(path.join(tmpdir(), 'kinema-qas-'));
const results = [];
const errors = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };

let app;
let w;
const wait = (ms) => w.waitForTimeout(ms);
async function launch() {
  app = await electron.launch({
    executablePath: require('electron'),
    args: ['.', '--no-sandbox', '--disable-gpu', '--force-device-scale-factor=1', `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'kinema-qas-ud-'))}`],
    env: { ...process.env, KINEMA_DATA_DIR: DATA, VITE_DEV_SERVER_URL: '', KINEMA_NO_TOUR: '1' },
  });
  w = await app.firstWindow();
  w.on('pageerror', (e) => errors.push(e.message));
  w.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await w.waitForSelector('[data-testid="new-project"]', { timeout: 20000 });
}
async function reopen() {
  await launch();
  await w.locator('[data-testid="project-grid"] > *').first().click();
  await w.waitForSelector('.kc-root [data-kroot]');
  await wait(600);
}
const file = () => {
  const root = path.join(DATA, 'Projects');
  return path.join(root, readdirSync(root).find((d) => existsSync(path.join(root, d, 'project.json'))), 'project.json');
};
const load = () => JSON.parse(readFileSync(file(), 'utf8'));
const layers = () => Object.values(load().document.nodes).filter((n) => n.parent);
const styles = (type) => layers().filter((n) => n.type === type).map((n) => n.styles.base);
const saved = () => wait(1900);

const layer = (i) => w.locator('.kc-root [data-kroot] > [data-kid]').nth(i);
async function select(i, shift) {
  const b = await layer(i).boundingBox();
  if (shift) await w.keyboard.down('Shift');
  await w.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  if (shift) await w.keyboard.up('Shift');
  await wait(200);
}
const field = (title) => w.locator(`[data-testid="design-panel"] .k-num:has(.k-num__label[title="${title}"]) input`).first();
async function draw(key, x, y, wd, h) {
  await w.keyboard.press('Escape');
  await w.keyboard.press(key);
  const f = await w.locator('.kc-root [data-kroot]').boundingBox();
  await w.mouse.move(f.x + x, f.y + y);
  await w.mouse.down();
  await w.mouse.move(f.x + x + wd, f.y + y + h, { steps: 4 });
  await w.mouse.up();
  await wait(300);
}

// ── 1. A drag is autosaved and survives the app being killed ──
await launch();
await w.getByTestId('new-project').click();
await w.getByRole('button', { name: /^create/i }).first().click();
await w.waitForSelector('.kc-root [data-kroot]');
await wait(600);
await draw('b', 60, 60, 120, 90);
await draw('b', 300, 60, 120, 90);
await w.keyboard.press('Escape');
await saved();
const before = styles('box')[0].left;
const b0 = await layer(0).boundingBox();
await w.mouse.move(b0.x + 60, b0.y + 45);
await w.mouse.down();
await w.mouse.move(b0.x + 60, b0.y + 185, { steps: 8 });
await w.mouse.move(b0.x + 100, b0.y + 185, { steps: 4 });
await w.mouse.up();
await saved();
app.process().kill('SIGKILL');
await reopen();
const [moved] = styles('box');
check('a canvas drag survives killing the app', moved.left !== before, `(left ${before} → ${moved.left})`);

// ── 2. Mixed fields: arrows are relative, typing keeps every character ──
await select(0);
await select(1, true);
const lefts = () => styles('box').map((s) => parseFloat(s.left));
const start = lefts();
await field('left').click();
await w.keyboard.press('Shift+ArrowUp');
await saved();
check('arrows on a Mixed field move each layer from its own value', lefts().every((v, i) => v === start[i] + 10), `(${start} → ${lefts()})`);
await field('left').click();
await w.keyboard.type('123');
check('a Mixed field shows what is typed', (await field('left').inputValue()) === '123', `(${await field('left').inputValue()})`);
await w.keyboard.press('Enter');
await saved();
check('the typed value reaches every layer', lefts().every((v) => v === 123), `(${lefts()})`);

// ── 3. Escape cancels; undo works from an untouched field; bad CSS is refused ──
await w.keyboard.press('Escape');
await select(1);
await field('left').click();
await w.keyboard.type('999');
await w.keyboard.press('Escape');
await saved();
check('Escape cancels a typed number', lefts()[1] === 123, `(${lefts()[1]})`);
await field('left').click();
await w.keyboard.press('Control+z');
await saved();
check('Ctrl+Z in an untouched field undoes the last change', lefts()[1] === start[1] + 10, `(${lefts()[1]})`);
await field('Width').fill('banana');
await w.keyboard.press('Enter');
await saved();
check('an invalid CSS value is refused', styles('box')[1].width !== 'banana', `(${styles('box')[1].width})`);

// ── 4. Timeline: held frame, duration edge, Delete ──
await app.close();
const project = load();
const target = Object.values(project.document.nodes).filter((n) => n.parent)[0];
target.animations = [{ id: 'qa', name: 'Fade', trigger: 'load', duration: 1000, delay: 0, easing: 'linear', iterations: 1, direction: 'normal', fill: 'both', keyframes: [{ id: 'k0', offset: 0, values: { opacity: 0 } }, { id: 'k1', offset: 1, values: { opacity: 1 } }] }];
writeFileSync(file(), JSON.stringify(project));
await reopen();
await select(0);
await w.locator('.k-titlebar__center button').nth(1).click(); // Animate
await wait(400);
if (!(await w.getByTestId('timeline').count())) await w.keyboard.press('Alt+t');
await w.getByTestId('tl-ruler').waitFor();
await wait(600);
const opacity = () => layer(0).evaluate((e) => Number(getComputedStyle(e).opacity));

const anim = () => Object.values(load().document.nodes).find((n) => n.id === target.id)?.animations ?? [];
const bar = await w.getByTestId('tl-bar').first().boundingBox();
const y = bar.y + bar.height / 2;
await w.mouse.move(bar.x + bar.width + 12, y); // just past the 100% keyframe diamond
await w.mouse.down();
await w.mouse.move(bar.x + bar.width + 72, y, { steps: 6 });
await w.mouse.up();
await saved();
check('the duration edge is grabbable next to the last keyframe', anim()[0].duration > 1000 && anim()[0].keyframes[1].offset === 1, `(${anim()[0].duration}ms)`);

const ruler = await w.getByTestId('tl-ruler').boundingBox();
await w.mouse.click(ruler.x + 40, ruler.y + ruler.height / 2);
await wait(300);
const held = await opacity();
check('scrubbing holds a frame and says so', held < 0.9 && (await w.getByTestId('tl-held').isVisible()), `(opacity ${held.toFixed(2)})`);
await w.locator('.k-titlebar__center button').nth(0).click(); // Design
await wait(500);
check('leaving Animate releases the held frame', (await opacity()) === 1, `(opacity ${await opacity()})`);

const count = layers().length;
await w.locator('.k-titlebar__center button').nth(1).click(); // Animate again
await wait(400);
await w.getByTestId('tl-bar').first().click({ position: { x: 30, y: 5 } });
await wait(200);
await w.keyboard.press('Delete');
await saved();
check('Delete on a clicked animation bar removes the animation, not the layer', anim().length === 0 && layers().length === count, `(${anim().length} animations, ${layers().length}/${count} layers)`);

await app.close();
check('no page or console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
