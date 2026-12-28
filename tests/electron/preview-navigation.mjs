// Preview must never navigate away from the previewed page (real Electron app). A srcdoc frame resolves
// relative links against Kinema's own index.html, so an unguarded `<a href="#">` loaded the app's home
// screen inside the preview.
// Run: npm run build && xvfb-run -a node tests/electron/preview-navigation.mjs
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const dataDir = mkdtempSync(path.join(tmpdir(), 'kinema-nav-'));
const results = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };

// An image that can be held back keeps a page "loading" for as long as we like.
let hold = false;
const held = [];
const PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const send = (res) => res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' }).end(PX);
const server = createServer((_q, res) => (hold ? held.push(res) : send(res)));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const slowImg = `http://127.0.0.1:${server.address().port}/slow.gif`;

const app = await electron.launch({
  executablePath: require('electron'),
  args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(dataDir, 'profile')}`], // own profile: Kinema is single-instance
  env: { ...process.env, KINEMA_DATA_DIR: dataDir, VITE_DEV_SERVER_URL: '', KINEMA_NO_TOUR: '1' },
});
await app.evaluate(({ shell }) => { globalThis.__opened = []; shell.openExternal = async (u) => void globalThis.__opened.push(u); });
const opened = () => app.evaluate(() => globalThis.__opened.splice(0));
const w = await app.firstWindow();
w.setDefaultTimeout(5000);
const errors = [];
w.on('pageerror', (e) => errors.push(e.message));
let strays = [];
w.on('framenavigated', (f) => { if (f !== w.mainFrame() && !/^about:(srcdoc|blank)/.test(f.url())) strays.push(f.url()); });
await w.waitForTimeout(1200);

// ── A two-page site with every kind of link ──
await w.getByTestId('new-project').click();
await w.waitForTimeout(400);
await w.getByRole('button', { name: /^create/i }).first().click();
await w.waitForSelector('.kc-root [data-kroot]');
await w.waitForTimeout(800);
await w.locator('.k-titlebar__logo').click();
await w.getByRole('menuitem', { name: /all projects/i }).click();
await w.waitForTimeout(800);
const id = readdirSync(path.join(dataDir, 'Projects'))[0];
const file = path.join(dataDir, 'Projects', id, 'project.json');
const project = JSON.parse(readFileSync(file, 'utf8'));
const { nodes, pages } = project.document;
const add = (root, nid, type, props, extra = {}) => {
  nodes[nid] = { id: nid, type, name: nid, parent: root, children: [], props, styles: { base: { display: 'block', padding: '6px', ...(extra.base ?? {}) } }, ...(extra.node ?? {}) };
  nodes[root].children.push(nid);
};
const home = pages[0].rootId;
nodes[home].styles.base = { width: '100%', position: 'relative' };
pages.push({ id: 'p_about', name: 'About', rootId: 'aboutroot' });
nodes.aboutroot = { ...structuredClone(nodes[home]), id: 'aboutroot', name: 'About', children: [] };
const link = (nid, href, node) => add(home, nid, 'link', { text: nid, href, attrs: { id: nid } }, { node });
const fade = { id: 'a1', name: 'Pop', trigger: 'click', duration: 300, delay: 0, iterations: 1, direction: 'normal', fill: 'both', easing: 'ease', keyframes: [{ id: 'k1', offset: 0, values: { opacity: 0.2 } }, { id: 'k2', offset: 1, values: { opacity: 1 } }] };
add(home, 'pic', 'image', { src: slowImg, alt: '' }, { base: { width: '10px', height: '10px' } });
link('hash', '#', { animations: [fade] });
link('hashtop', '#top');
link('hashid', '#target');
link('hashmissing', '#nowhere');
link('empty', '#');
link('relative', 'pricing');
link('relhtml', './index.html?x=1');
link('web', 'https://example.com/a');
link('mail', 'mailto:hi@example.com');
link('about', 'page:p_about');
add(home, 'svgs', 'svg', { svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="300" height="50" viewBox="0 0 300 50"><a href="#"><rect id="svga" width="90" height="50" fill="red"/></a><a xlink:href="other.html"><rect id="svgx" x="100" width="90" height="50" fill="blue"/></a></svg>' });
add(home, 'space', 'box', {}, { base: { height: '3000px' } });
add(home, 'target', 'text', { text: 'Target', attrs: { id: 'target' } });
add(home, 'space2', 'box', {}, { base: { height: '3000px' } });
add('aboutroot', 'abouttext', 'text', { text: 'About page', attrs: { id: 'abouttext' } });
writeFileSync(file, JSON.stringify(project));
await w.getByText(project.name, { exact: true }).first().dblclick();
await w.waitForSelector('.kc-root [data-kroot]');
await w.waitForTimeout(500);
await w.locator('[data-tour="mode-preview"]').click();

const active = async () => {
  await w.waitForSelector('.k-preview__frame[data-active="true"]', { state: 'attached' });
  return (await w.$('.k-preview__frame[data-active="true"]')).contentFrame();
};
const ready = async (sel) => {
  for (let i = 0; i < 50; i++) {
    const f = await active();
    if (await f?.$(sel).catch(() => null)) return f;
    await w.waitForTimeout(100);
  }
  throw new Error(`preview never showed ${sel}`);
};
const reset = async () => {
  if (!(await w.$('.k-preview'))) await w.locator('[data-tour="mode-preview"]').click();
  await w.getByRole('button', { name: 'Replay' }).click();
  await w.waitForTimeout(250);
  strays = [];
  return ready('#hash');
};
/** Runs `act`, then asserts the frame, the preview and the editor are all still where they were. */
const stays = async (name, act, also = async () => true) => {
  let f = await reset();
  let note = '';
  let ok = false;
  try {
    await act(f);
    await w.waitForTimeout(350);
    f = await active();
    const href = await f.evaluate(() => location.href);
    const editor = await w.evaluate(() => !!document.querySelector('.k-preview') && !!document.querySelector('.k-titlebar') && document.querySelectorAll('.k-preview__frame').length === 2);
    const extra = await also(f);
    ok = /^about:srcdoc/.test(href) && !strays.length && editor && extra && app.windows().length === 1;
    note = ok ? '' : JSON.stringify({ href, strays, editor, extra });
  } catch (e) {
    note = e.message.split('\n')[0];
  }
  check(name, ok, note);
};
const y = (f) => f.evaluate(() => Math.round(scrollY));
const sees = (sel) => async (f) => !!(await f.$(sel));

// ── Links ──
await stays('href="#" stays, and its click animation runs', (f) => f.click('#hash'), (f) => f.evaluate(() => document.querySelector('#hash').classList.contains('is-clicked')));
await stays('href="#" scrolls to the top', async (f) => { await f.evaluate(() => scrollTo(0, 60)); await f.evaluate(() => document.querySelector('#hash').click()); }, async (f) => (await y(f)) === 0);
await stays('href="#top" scrolls to the top', async (f) => { await f.evaluate(() => scrollTo(0, 900)); await f.evaluate(() => document.querySelector('#hashtop').click()); }, async (f) => (await y(f)) === 0);
await stays('href="#id" scrolls to the element', (f) => f.click('#hashid'), (f) => f.evaluate(() => Math.abs(document.querySelector('#target').getBoundingClientRect().top) < 3 && scrollY > 2000));
await stays('href="#missing" does nothing', (f) => f.click('#hashmissing'), async (f) => (await y(f)) === 0);
await stays('empty href', async (f) => { await f.evaluate(() => document.querySelector('#empty').setAttribute('href', '')); await f.click('#empty'); });
await stays('unknown relative path', (f) => f.click('#relative'));
await stays('relative path with a query', (f) => f.click('#relhtml'));
await stays('Enter on a focused "#" link', async (f) => { await f.focus('#hash'); await w.keyboard.press('Enter'); });
for (const nid of ['hash', 'empty', 'relative']) {
  await stays(`middle click on ${nid}`, (f) => f.click(`#${nid}`, { button: 'middle' }));
  await stays(`Ctrl+click on ${nid}`, (f) => f.click(`#${nid}`, { modifiers: ['Control'] }));
}
await stays('Shift+click on relative', (f) => f.click('#relative', { modifiers: ['Shift'] }));
await stays('target="_blank" "#" link', async (f) => { await f.evaluate(() => document.querySelector('#hash').setAttribute('target', '_blank')); await f.click('#hash'); });
await stays('SVG <a href="#">', (f) => f.click('#svga'));
await stays('SVG <a xlink:href>', (f) => f.click('#svgx'));
await stays('a page script calling stopPropagation', async (f) => { await f.evaluate(() => document.querySelector('#hash').addEventListener('click', (e) => e.stopImmediatePropagation())); await f.click('#hash'); });
await stays('a page script cancelling the click is respected', async (f) => {
  await f.evaluate(() => document.querySelector('#hashid').addEventListener('click', (e) => { e.preventDefault(); window.__seen = e.defaultPrevented; }));
  await f.click('#hashid');
}, async (f) => (await y(f)) === 0 && (await f.evaluate(() => window.__seen === true)));
await opened();
await stays('https link opens externally', (f) => f.click('#web'), async () => JSON.stringify(await opened()) === '["https://example.com/a"]');
await stays('mailto link opens externally', (f) => f.click('#mail'), async () => JSON.stringify(await opened()) === '["mailto:hi@example.com"]');
await stays('page link switches page', (f) => f.click('#about'), sees('#abouttext'));
await w.getByRole('button', { name: 'Design', exact: true }).first().click().catch(() => {});
if (await w.$('.k-preview')) await w.locator('[data-tour="mode-design"]').click();
await w.waitForTimeout(300);

// ── Forms ──
const form = (attrs) => (f) => f.evaluate((a) => {
  document.querySelector('#hash').insertAdjacentHTML('beforebegin', `<form id="form" ${a}><input id="field" name="q"><button id="send">Send</button></form>`);
}, attrs);
for (const [name, attrs] of [['no action', ''], ['relative action', 'action="send"'], ['POST to the web', 'method="post" action="https://example.com/x"']]) {
  await stays(`form submit button (${name})`, async (f) => { await form(attrs)(f); await f.click('#send'); });
  await stays(`form Enter key (${name})`, async (f) => { await form(attrs)(f); await f.fill('#field', 'hi'); await f.press('#field', 'Enter'); });
}
await stays('form.submit() from a script', async (f) => { await form('action="send"')(f); await f.evaluate(() => document.querySelector('#form').submit()); });

// ── Scripts ──
for (const code of ["location.href = '#'", "location = 'index.html'", "location.assign('')", "location.replace('../')", "location.href = 'https://example.com/'"])
  await stays(code, (f) => f.evaluate((c) => { const url = /'(.*)'/.exec(c)[1]; if (/assign/.test(c)) location.assign(url); else if (/replace/.test(c)) location.replace(url); else location.href = url; }, code));
await stays("location.hash = 'target' still scrolls", (f) => f.evaluate(() => { location.hash = 'target'; }), async (f) => (await y(f)) > 2000);

// ── Before the frame's load event ──
await reset();
hold = true;
await w.getByRole('button', { name: 'Replay' }).click();
let early = null;
for (let i = 0; i < 40 && !early; i++) {
  await w.waitForTimeout(50);
  for (const f of w.frames()) if (f !== w.mainFrame() && (await f.evaluate(() => document.readyState !== 'complete' && !!document.querySelector('#relative')).catch(() => false))) early = f;
}
check('a page can be caught while still loading', early);
if (early) {
  await early.evaluate(() => { document.querySelector('#hash').click(); document.querySelector('#relative').click(); });
  await w.waitForTimeout(300);
  check('clicks before load do not navigate', !strays.length && /^about:srcdoc/.test(early.url()), JSON.stringify(strays));
}
hold = false;
held.splice(0).forEach(send);
await w.waitForTimeout(400);
check('the page still appears afterwards', await sees('#hash')(await active()));

// ── Defence in depth ──
// A frame without any page-side guard: the main process alone must stop it.
strays = [];
await w.evaluate(() => {
  const f = document.createElement('iframe');
  f.id = 'bare';
  f.srcdoc = '<a href="#">x</a>';
  document.body.append(f);
});
await w.waitForTimeout(300);
const bare = await (await w.$('#bare')).contentFrame();
await bare.evaluate(() => { document.querySelector('a').click(); }).catch(() => {});
await w.waitForTimeout(400);
check('the main process blocks an unguarded frame from loading the app', !strays.length && /^about:srcdoc/.test(await w.evaluate(() => document.querySelector('#bare').contentWindow.location.href)), JSON.stringify(strays));
await w.evaluate(() => document.querySelector('#bare').remove());
// A preview frame that does get replaced is put back.
await reset();
await w.evaluate(() => {
  const f = document.querySelector('.k-preview__frame[data-active="true"]');
  f.removeAttribute('srcdoc');
  f.src = URL.createObjectURL(new Blob(['<p id="other">Somewhere else</p>'], { type: 'text/html' }));
});
await w.waitForTimeout(800);
const back = await active();
check('a preview frame that ends up elsewhere is reloaded', (await sees('#hash')(back)) && !(await back.$('#other')));
strays = [];
await back.click('#hash').catch(() => {});
await w.waitForTimeout(300);
check('and is guarded again', !strays.length && (await sees('#hash')(await active())));
await (await active()).focus('#hash').catch(() => {});
await w.keyboard.press('Escape');
await w.waitForTimeout(300);
check('Escape inside the page still closes Preview, back in the editor', !(await w.$('.k-preview')) && !!(await w.$('.kc-root [data-kroot]')));

await app.close();
server.closeAllConnections();
server.close();
check('no renderer errors', errors.length === 0, errors.slice(0, 3).join(' | '));
process.exit(results.every(Boolean) ? 0 : 1);
