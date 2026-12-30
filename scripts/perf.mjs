// Measures the built desktop app: start-up, opening a project, editing a large page, dragging,
// opening the main surfaces, and memory after repeated use. Prints JSON.
// Run: npm run build && xvfb-run -a node scripts/perf.mjs   (RUNS=n start-up samples, default 5)
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const tmp = mkdtempSync(path.join(tmpdir(), 'kinema-perf-'));
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const r1 = (n) => Math.round(n * 10) / 10;
const launch = async (data) => {
  const t0 = Date.now();
  const app = await electron.launch({
    executablePath: require('electron'),
    args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(tmp, 'profile')}`],
    env: { ...process.env, KINEMA_DATA_DIR: path.join(tmp, data), KINEMA_NO_TOUR: '1', VITE_DEV_SERVER_URL: '' },
  });
  const win = await app.firstWindow();
  await win.getByText('Landing page', { exact: true }).first().waitFor();
  return { app, win, ms: Date.now() - t0 };
};
const out = {};

// ── start-up ──
const starts = [];
const fcp = [];
for (let i = 0; i < Number(process.env.RUNS ?? 5); i++) {
  const { app, win, ms } = await launch('empty');
  starts.push(ms);
  fcp.push(await win.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0));
  await app.close();
}
out.startToHomeMs = median(starts);
out.firstPaintMs = Math.round(median(fcp));

const { app, win } = await launch('data');
await win.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
const cdp = await win.context().newCDPSession(win);
const heap = async () => {
  // collect twice, including detached DOM: gc() alone leaves listeners that look like a leak
  for (let i = 0; i < 2; i++) {
    await cdp.send('HeapProfiler.collectGarbage');
    await win.waitForTimeout(100);
  }
  const { metrics } = await cdp.send('Performance.getMetrics');
  const g = (n) => metrics.find((m) => m.name === n)?.value ?? 0;
  return { mb: r1(g('JSHeapUsedSize') / 1e6), nodes: g('Nodes'), listeners: g('JSEventListeners') };
};
await cdp.send('Performance.enable');
/** Runs `fn` while recording frame gaps; returns avg/worst frame. */
const frames = async (fn) => {
  await win.evaluate(() => {
    const f = (window.__f = { t: [], on: true });
    const tick = (t) => (f.t.push(t), f.on && requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  });
  await fn();
  return win.evaluate(() => {
    window.__f.on = false;
    const g = window.__f.t.slice(1).map((t, i) => t - window.__f.t[i]).sort((a, b) => a - b);
    return { avg: Math.round((g.reduce((a, b) => a + b, 0) / g.length) * 10) / 10, p95: Math.round(g[Math.floor(g.length * 0.95)] * 10) / 10, worst: Math.round(g.at(-1)) };
  });
};
/** Time from an action until `sel` is painted. */
const until = async (act, sel) => {
  const t = Date.now();
  await act();
  await win.locator(sel).first().waitFor();
  await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
  return Date.now() - t;
};

// ── open a project ──
await win.getByText('Landing page', { exact: true }).first().click();
await win.waitForTimeout(400);
out.createProjectMs = await until(() => win.getByRole('button', { name: /^create/i }).first().click(), '.kc-root [data-kroot] > [data-kid]');
await win.waitForTimeout(1500);

// ── a large page ──
const mod = 'Control';
await win.locator('.kc-root').first().click({ position: { x: 5, y: 5 }, force: true }).catch(() => {});
for (let i = 0; i < 2; i++) {
  await win.keyboard.press(`${mod}+a`);
  await win.keyboard.press(`${mod}+c`);
  await win.keyboard.press(`${mod}+v`);
  await win.waitForTimeout(700);
}
out.layers = await win.evaluate(() => document.querySelectorAll('.kc-root [data-kid]').length);
await win.waitForTimeout(2500);
await win.keyboard.press('Escape');
const el = win.locator('.kc-root [data-kroot] > [data-kid]').first();
const box = await el.boundingBox();
if (box) {
  const x = box.x + 30, y = Math.max(box.y, 120) + 12;
  await win.mouse.click(x, y);
  await win.waitForTimeout(300);
  out.nudge = await frames(async () => { for (let i = 0; i < 40; i++) { await win.keyboard.press('ArrowRight'); await win.waitForTimeout(16); } });
  out.drag = await frames(async () => {
    await win.mouse.move(x, y); await win.mouse.down();
    for (let i = 0; i < 60; i++) { await win.mouse.move(x + i * 3, y + i); await win.waitForTimeout(12); }
    await win.mouse.up();
  });
  await win.keyboard.press(`${mod}+z`);
}
out.zoom = await frames(async () => { await win.mouse.move(700, 450); await win.keyboard.down(mod); for (let i = 0; i < 30; i++) { await win.mouse.wheel(0, i < 15 ? -60 : 60); await win.waitForTimeout(16); } await win.keyboard.up(mod); });
out.pan = await frames(async () => { for (let i = 0; i < 40; i++) { await win.mouse.wheel(0, i < 20 ? 80 : -80); await win.waitForTimeout(16); } });

// ── surfaces ──
out.previewMs = await until(() => win.keyboard.press(`${mod}+Enter`), '.k-preview iframe, iframe[title]').catch(() => null);
await win.waitForTimeout(800);
await win.keyboard.press('Escape');
await win.waitForTimeout(600);

// ── repeated use ──
out.memoryStart = await heap();
for (let i = 0; i < 12; i++) {
  await win.keyboard.press(`${mod}+Enter`); await win.waitForTimeout(350); await win.keyboard.press('Escape'); await win.waitForTimeout(150);
  await win.keyboard.press(`${mod}+i`); await win.waitForTimeout(150); await win.keyboard.press(`${mod}+i`); await win.waitForTimeout(100);
  await win.keyboard.press(`${mod}+k`); await win.waitForTimeout(150); await win.keyboard.press('Escape'); await win.waitForTimeout(100);
}
await win.waitForTimeout(2500);
out.memoryAfter12 = await heap();
console.log(JSON.stringify(out, null, 1));
await app.close();
process.exit(0);
