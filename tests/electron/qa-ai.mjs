// Where AI and Library sections land on a Free page: never inside one another, never on top of
// each other (at every breakpoint), and Regenerate replaces instead of piling up.
// Run: npm run build && xvfb-run -a node tests/electron/qa-ai.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const tmp = mkdtempSync(path.join(tmpdir(), 'kinema-qaai-'));
const port = Number(process.env.MOCK_PORT ?? 11551);
const mock = spawn(process.execPath, ['tests/mock-ollama/server.mjs', String(port)], { env: { ...process.env, MOCK_DELAY_MS: '1' }, stdio: 'ignore' });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };
const app = await electron.launch({
  executablePath: require('electron'), args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${tmp}/profile`],
  env: { ...process.env, KINEMA_DATA_DIR: `${tmp}/data`, KINEMA_NO_TOUR: '1', VITE_DEV_SERVER_URL: '' },
});
try {
  const win = await app.firstWindow();
  win.setDefaultTimeout(8000);
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  await win.evaluate((p) => localStorage.setItem('kinema.ai.baseUrl', JSON.stringify(`http://127.0.0.1:${p}`)), port);
  await win.reload();
  await win.getByTestId('new-project').click();
  await win.getByRole('button', { name: /create project/i }).click();
  await win.waitForSelector('.kc-root');
  await win.keyboard.press('Control+i');
  await win.getByTestId('ai-status').filter({ hasText: 'Connected' }).waitFor();
  const shot = (n) => process.env.OUT && win.screenshot({ path: path.join(process.env.OUT, `${n}.png`) });

  /** the page's top-level blocks, top to bottom, as laid out on the canvas */
  const blocks = () =>
    win.evaluate(() =>
      [...document.querySelectorAll('.kc-root [data-kroot] > [data-kid]')]
        .map((el) => ({ id: el.getAttribute('data-kid'), top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight }))
        .sort((a, b) => a.top - b.top),
    );
  const overlaps = (list) => list.slice(1).filter((b, i) => b.top < list[i].bottom - 1).length;
  const generate = async (prompt) => {
    await win.getByTestId('ai-prompt').fill(prompt);
    await win.getByTestId('ai-generate').click();
    await win.getByTestId('ai-applied').getByText('Applied', { exact: true }).waitFor({ timeout: 20000 }).catch(async (e) => { console.log(await win.getByTestId('ai-panel').innerText()); await shot('fail'); throw e; });
    await win.waitForTimeout(150);
  };

  await generate('A hero for a bakery');
  const [first] = await blocks();
  check('a section on an empty page starts at the top', first?.top === 0, `top=${first?.top}`);
  // the result is selected now: the next one must not go into it
  await generate('Pricing for the bakery');
  let list = await blocks();
  check('the second section is its own page block', list.length === 2, `blocks=${list.length}`);
  check('…below the first, not on top of it', list.length === 2 && overlaps(list) === 0 && list[1].id !== first.id);
  await shot('two-sections');

  // select something inside the first section: the next one goes right after that block
  await win.getByTestId('ai-prompt').press('Escape');
  await win.keyboard.press('Control+0');
  await win.waitForTimeout(400);
  const heading = win.locator(`.kc-root [data-kid="${first.id}"] h1, .kc-root [data-kid="${first.id}"] h2`).first();
  await heading.dblclick({ force: true });
  await win.keyboard.press('Escape');
  const second = list[1];
  await generate('Opening hours');
  list = await blocks();
  check('with a layer selected, the section goes after its block', list.length === 3 && list[0].id === first.id && list[2].id === second.id, list.map((b) => b.top).join(','));
  check('…and pushes the blocks below down', overlaps(list) === 0);
  await shot('mid-page');

  const middle = list[1].id;
  await win.getByTestId('ai-again').click();
  await win.getByTestId('ai-applied').getByText('Applied', { exact: true }).waitFor({ timeout: 20000 });
  await win.waitForTimeout(200);
  list = await blocks();
  check('Regenerate replaces the result instead of adding another', list.length === 3 && list[1].id !== middle && overlaps(list) === 0, `blocks=${list.length}`);
  await win.getByTestId('ai-undo').click();
  await win.waitForTimeout(200);
  list = await blocks();
  check('…in one undo step', list.length === 3 && list[1].id === middle, `blocks=${list.length}`);

  // the Library's sections follow the same rule
  await win.getByRole('button', { name: 'Close assistant' }).click();
  await win.locator('[data-tour="library-sections"]').click();
  await win.locator('[data-item="hero-centered"]').click();
  await win.waitForTimeout(300);
  list = await blocks();
  check('a Library section does not cover the page', list.length === 4 && overlaps(list) === 0, list.map((b) => `${b.top}-${b.bottom}`).join(' '));
  await shot('library-section');

  const devices = win.locator('.k-titlebar__right .k-seg button');
  for (const [i, name] of [[1, 'tablet'], [2, 'mobile']]) {
    await devices.nth(i).click();
    await win.waitForTimeout(300);
    list = await blocks();
    check(`no overlap on ${name}`, list.length === 4 && overlaps(list) === 0, list.map((b) => `${b.top}-${b.bottom}`).join(' '));
    await shot(name);
  }
  // a new blank page, six Library sections in a row (two of them forms), with a click on empty canvas in between
  await devices.nth(0).click();
  await win.locator('[data-action="add-page"]').click();
  await win.keyboard.press('Escape');
  await win.waitForTimeout(200);
  const assistant = win.getByRole('button', { name: 'Close assistant' });
  if (await assistant.isVisible()) await assistant.click();
  if (!(await win.locator('[data-item="navbar-simple"]').isVisible())) await win.locator('[data-tour="library-sections"]').click();
  const ids = ['navbar-simple', 'hero-centered', 'form-login', 'form-signup', 'card-pricing', 'tooltip'];
  for (const [i, id] of ids.entries()) {
    await win.locator(`[data-item="${id}"]`).click();
    await win.waitForTimeout(250);
    // deselect by clicking the empty canvas beside the page
    if (i === 0) await win.locator('.kc-viewport').click({ position: { x: 5, y: 200 } });
  }
  /** nothing inside another block's form, nothing past the bottom of the page */
  const page = () =>
    win.evaluate(() => {
      const root = document.querySelector('.kc-root [data-kroot]');
      return { height: root.clientHeight, forms: root.querySelectorAll('form form').length };
    });
  for (const [i, name] of [[0, 'desktop'], [2, 'mobile']]) {
    await devices.nth(i).click();
    await win.waitForTimeout(300);
    const l = await blocks();
    const p = await page();
    check(`six sections on ${name}: each a page block, none overlapping`, l.length === 6 && overlaps(l) === 0 && l[0].top === 0, l.map((b) => `${b.top}-${b.bottom}`).join(' '));
    check(`…no form in a form, nothing cut off (${name})`, p.forms === 0 && Math.max(...l.map((b) => b.bottom)) <= p.height, `page=${p.height}`);
    await shot(`six-${name}`);
  }
  await devices.nth(0).click();
  for (let i = 0; i < ids.length; i++) await win.getByRole('button', { name: 'Undo', exact: true }).click();
  await win.waitForTimeout(200);
  check('one undo per insert', (await blocks()).length === 0);
  check('no errors', !errors.length, errors.join(' | '));
} finally {
  await app.close();
  mock.kill();
}
process.exit(failed ? 1 : 0);
