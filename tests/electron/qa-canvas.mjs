// Canvas and structure-editing regressions, driven with real pointer and keyboard input:
//  grouping keeps every breakpoint, repeated paste stays beside, typed inspector values survive a
//  canvas click, instances follow the master's size, no component inside itself, save while
//  typing, keys after using Layers, handle click without drag, instance text override.
// Run: npm run build && xvfb-run -a node tests/electron/qa-canvas.mjs
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };
const data = mkdtempSync(path.join(tmpdir(), 'kinema-qac-'));
const app = await electron.launch({
  executablePath: require('electron'),
  args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'kinema-qac-u-'))}`],
  env: { ...process.env, KINEMA_DATA_DIR: data, VITE_DEV_SERVER_URL: '', KINEMA_NO_TOUR: '1' },
});
const w = await app.firstWindow();
w.setDefaultTimeout(8000);
const errors = [];
w.on('pageerror', (e) => errors.push(e.message));
w.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
const wait = (ms = 250) => w.waitForTimeout(ms);
await wait(1200);

const rows = () => w.evaluate(() => [...document.querySelectorAll('.kl-row')].map((r) => ({ id: r.dataset.id, depth: Number(r.style.getPropertyValue('--depth')), selected: !!r.dataset.selected })));
const top = () => w.locator('.kc-root [data-kroot] > [data-kid]');
const sizes = () => top().evaluateAll((a) => a.map((e) => [e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight]));
const texts = () => {
  const dir = path.join(data, 'Projects');
  return readdirSync(dir).flatMap((id) => Object.values(JSON.parse(readFileSync(path.join(dir, id, 'project.json'))).document.nodes).map((n) => n.props.text).filter(Boolean));
};
const clickCentre = async (locator) => { const b = await locator.boundingBox(); await w.mouse.click(b.x + b.width / 2, b.y + b.height / 2); await wait(); };
const emptyCanvas = async () => { await w.locator('.kc-viewport').click({ position: { x: 6, y: 6 } }); await wait(150); };
const breakpoint = async (i) => { await w.locator('.k-hstack.k-no-drag').filter({ has: w.locator('.k-titlebar__width') }).locator('button').nth(i).click(); await wait(600); };
const drag = async (x1, y1, x2, y2) => { await w.mouse.move(x1, y1); await w.mouse.down(); await w.mouse.move(x2, y2, { steps: 5 }); await w.mouse.up(); await wait(200); };
const box = async (x, y, width, height) => { const f = await w.locator('.kc-root').boundingBox(); await w.keyboard.press('b'); await drag(f.x + x, f.y + y, f.x + x + width, f.y + y + height); };
const newProject = async (template) => {
  if (await w.locator('.k-titlebar__logo').count()) {
    await w.locator('.k-titlebar__logo').click();
    await w.getByRole('menuitem', { name: /all projects/i }).click();
    await wait(600);
  }
  if (template) await w.getByText(template, { exact: true }).first().click();
  else await w.getByTestId('new-project').click();
  await wait();
  await w.getByRole('button', { name: /^create/i }).first().click();
  await w.waitForSelector('.kc-root [data-kroot]');
  await wait(900);
};

/** One failing step must not hide the checks of the other sections. */
async function section(title, run) {
  try {
    await run();
  } catch (e) {
    check(`${title}: ran to the end`, false, e.message.split('\n')[0]);
  }
}

await section('group keeps the responsive layout', async () => {
  await newProject('Landing page');
  const layout = () => w.evaluate(() => {
    const root = document.querySelector('.kc-root [data-kroot]');
    const o = root.getBoundingClientRect();
    const z = o.width / root.offsetWidth;
    return Object.fromEntries([...root.querySelectorAll('[data-kid]')].map((e) => { const r = e.getBoundingClientRect(); return [e.dataset.kid, [(r.x - o.x) / z, (r.y - o.y) / z, r.width / z, r.height / z].map(Math.round)]; }));
  });
  const moved = (a, b) => Object.keys(a).filter((k) => b[k] && a[k].some((v, i) => Math.abs(v - b[k][i]) > 2)).length;
  await breakpoint(2);
  const mobile = await layout();
  await breakpoint(0);
  const sections = (await rows()).filter((r) => r.depth === 1);
  await w.locator(`.kl-row[data-id="${sections[1].id}"]`).click();
  await w.locator(`.kl-row[data-id="${sections[2].id}"]`).click({ modifiers: ['Control'] });
  await w.keyboard.press('Control+g');
  await wait(600);
  await breakpoint(2);
  let n = moved(mobile, await layout());
  check('group leaves the mobile layout where it was', n === 0, `(${n} layers moved)`);
  await w.keyboard.press('Control+Shift+G');
  await wait(600);
  n = moved(mobile, await layout());
  check('ungroup leaves the mobile layout where it was', n === 0, `(${n} layers moved)`);
  await breakpoint(0);
});

await section('paste, save while typing, handle click', async () => {
  await newProject();
  await box(60, 60, 110, 80);
  await w.keyboard.press('Control+c');
  for (let i = 0; i < 2; i++) { await w.keyboard.press('Control+v'); await wait(300); }
  const depths = (await rows()).slice(1).map((r) => r.depth);
  check('repeated paste adds siblings', depths.length === 3 && depths.every((d) => d === 1), JSON.stringify(depths));
});

await section('typed values survive a canvas click and go to the layer that was selected', async () => {
  await clickCentre(top().last());
  const values = await w.locator('input').evaluateAll((a) => a.map((e) => e.parentElement.textContent));
  await w.locator('input').nth(values.indexOf('X')).click();
  await w.keyboard.press('Control+a');
  await w.keyboard.type('400');
  const before = await sizes();
  await emptyCanvas();
  const after = await sizes();
  check('typed X is applied when clicking the canvas', after[2][0] === 400 && after[0][0] === before[0][0] && after[1][0] === before[1][0], JSON.stringify(after.map((s) => s[0])));
});

await section('arrow keys go to the canvas after using Layers', async () => {
  await w.locator('.kl-row').nth(1).click();
  await clickCentre(top().last());
  const sel = (await rows()).findIndex((r) => r.selected);
  const y0 = (await sizes()).map((s) => s[1]);
  await w.keyboard.press('ArrowDown');
  await wait();
  const y1 = (await sizes()).map((s) => s[1]);
  check('ArrowDown nudges after using Layers', (await rows()).findIndex((r) => r.selected) === sel && y1[2] === y0[2] + 1, `(${y0} → ${y1})`);
});

await section('pressing a resize handle without dragging changes nothing', async () => {
  await emptyCanvas();
  const f = await w.locator('.kc-root').boundingBox();
  await w.keyboard.press('t');
  await w.mouse.click(f.x + 300, f.y + 250);
  await wait();
  await w.keyboard.type('Hi');
  await w.keyboard.press('Escape');
  await wait();
  const style = await w.locator('.kc-root p').getAttribute('style');
  await clickCentre(w.locator('.kc-overlay [data-handle="se"]'));
  check('a click on a handle does not resize', (await w.locator('.kc-root p').getAttribute('style')) === style);
});

await section('save while typing', async () => {
  const p = await w.locator('.kc-root p').boundingBox();
  await w.mouse.dblclick(p.x + p.width / 2, p.y + p.height / 2);
  await wait();
  await w.keyboard.press('Control+a');
  await w.keyboard.type('Saved mid-edit');
  await w.keyboard.press('Control+s');
  await wait(500);
  check('Ctrl+S saves the text being typed', texts().includes('Saved mid-edit'));
  check('…and editing continues', (await w.locator('[data-kediting]').count()) === 1);
  await w.keyboard.press('Escape');
  await wait();
});

await section('components', async () => {
  await newProject();
  await box(60, 60, 220, 160);
  await w.keyboard.press('t');
  const f2 = await w.locator('.kc-root').boundingBox();
  await w.mouse.click(f2.x + 100, f2.y + 110);
  await wait();
  await w.keyboard.type('Card title');
  await w.keyboard.press('Escape');
  await wait();
  // nest the text in the box through the Layers panel
  const r1 = await w.locator('.kl-row').nth(1).boundingBox();
  const r2 = await w.locator('.kl-row').nth(2).boundingBox();
  await drag(r2.x + 60, r2.y + 14, r1.x + 60, r1.y + 14);
  await w.locator('.kl-row').nth(1).click();
  await w.keyboard.press('Control+Alt+k');
  await wait(500);
  await w.keyboard.press('Control+d');
  await wait(300);

  // instance text override by double-click
  await emptyCanvas();
  const label = () => w.locator('.kc-root [data-kroot] [data-kinst] p');
  await clickCentre(label().last());
  const l = await label().last().boundingBox();
  await w.mouse.dblclick(l.x + l.width / 2, l.y + l.height / 2);
  await wait(400);
  const editable = await w.locator('[data-kediting]').count();
  if (editable) {
    await w.keyboard.press('Control+a');
    await w.keyboard.type('Only here');
    await w.keyboard.press('Escape');
    await wait();
  }
  const shown = await label().allInnerTexts();
  check('double-click overrides the text of one instance', editable === 1 && shown[0] === 'Card title' && shown[1] === 'Only here', JSON.stringify(shown));

  await emptyCanvas();
  const inst = await top().last().boundingBox();
  await w.mouse.click(inst.x + inst.width - 12, inst.y + inst.height - 12, { button: 'right' });
  await wait(400);
  check('the instance context menu offers its component actions', (await w.getByRole('menuitem', { name: /edit component|detach instance|reset overrides/i }).count()) === 3);
  await w.keyboard.press('Escape');
  await wait(300);

  // master size flows to instances
  await w.keyboard.press('Control+c');
  await w.getByRole('button', { name: 'Edit component' }).click();
  await wait(700);
  await w.locator('.kl-row').first().click();
  await wait();
  const fields = await w.locator('input').evaluateAll((a) => a.map((e) => e.parentElement.textContent));
  await w.locator('input').nth(fields.indexOf('W')).fill('300');
  await w.keyboard.press('Enter');
  await wait(300);
  // and the copied instance cannot be pasted into its own master
  await emptyCanvas();
  await w.keyboard.press('Control+v');
  await wait(500);
  const count = await w.locator('.k-compbar__meta').textContent();
  check('a component cannot be pasted into itself', count.startsWith('2 '), `(${count})`);
  await w.locator('.k-compbar__done').click();
  await wait(700);
  const widths = (await sizes()).map((s) => s[2]);
  check('instances follow the master width', widths.length === 2 && widths.every((x) => x === 300), JSON.stringify(widths));
});

check('no renderer errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await app.close();
process.exit(results.every(Boolean) ? 0 : 1);
