// First AI set-up without a terminal: Ollama has no models → download one in Kinema (the connection drops once) → ready.
// Run: npm run build && xvfb-run -a node tests/electron/ai-setup.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const tmp = mkdtempSync(path.join(tmpdir(), 'kinema-aisetup-'));
const port = Number(process.env.MOCK_PORT ?? 11571);
const mock = spawn(process.execPath, ['tests/mock-ollama/server.mjs', String(port)], { env: { ...process.env, MOCK_EMPTY: '1', MOCK_PULL_DROPS: '1' }, stdio: 'ignore' });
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
  await win.evaluate((p) => localStorage.setItem('kinema.ai.baseUrl', `http://127.0.0.1:${p}`), port);
  await win.getByTestId('new-project').click();
  await win.getByRole('button', { name: /create project/i }).click();
  await win.waitForSelector('.kc-root');
  await win.keyboard.press('Control+i');
  await win.getByTestId('ai-settings').click();
  const url = win.locator('[data-testid="ai-settings-panel"] input').first();
  await url.fill(`http://127.0.0.1:${port}`);
  await url.press('Enter');
  await win.keyboard.press('Escape');
  const shot = (n) => process.env.OUT && win.screenshot({ path: path.join(process.env.OUT, `${n}.png`) });
  const pull = win.getByTestId('ai-pull').first();
  await pull.waitFor();
  check('an empty Ollama offers models to download', /Download a model/.test(await win.getByTestId('ai-setup').innerText()));
  await shot('setup-empty');
  await pull.click();
  const card = win.getByTestId('ai-pull-progress');
  await card.getByText(/%/).waitFor();
  await shot('setup-progress');
  await card.getByRole('button', { name: 'Continue' }).waitFor();
  check('a dropped download says so and can continue', /interrupted/.test(await card.innerText()));
  await card.getByRole('button', { name: 'Continue' }).click();
  await win.getByTestId('ai-status').filter({ hasText: 'Connected · 1 model' }).waitFor();
  check('the model is ready without a restart', (await win.getByTestId('ai-model-picker').isVisible()) && !(await card.isVisible()));
  await shot('setup-done');
  check('no errors', !errors.length, errors.join(' | '));
} finally {
  await app.close();
  mock.kill();
}
process.exit(failed ? 1 : 0);
