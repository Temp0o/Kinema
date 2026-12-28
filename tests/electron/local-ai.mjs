// Kinema starts an installed-but-stopped Ollama and loads the best model. A fake `ollama` on PATH runs the mock server.
// Run: npm run build && xvfb-run -a node tests/electron/local-ai.mjs   (needs port 11434 free; Linux only)
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const dir = mkdtempSync(path.join(tmpdir(), 'kinema-ai-'));
const pidFile = path.join(dir, 'pid');
writeFileSync(path.join(dir, 'ollama'), `#!/bin/sh\necho $$ > "${pidFile}"\nexec "${process.execPath}" "${path.resolve('tests/mock-ollama/server.mjs')}" 11434\n`);
chmodSync(path.join(dir, 'ollama'), 0o755);
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? '  ok ' : 'FAIL '} ${name} ${extra}`); };
const api = (p) => fetch(`http://127.0.0.1:11434${p}`).then((r) => r.json()).catch(() => null);
if (await api('/api/version')) { console.log('SKIP port 11434 is in use'); process.exit(0); }
const app = await electron.launch({
  executablePath: require('electron'), args: ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(dir, 'profile')}`],
  env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, KINEMA_DATA_DIR: path.join(dir, 'data'), KINEMA_NO_TOUR: '1', VITE_DEV_SERVER_URL: '' },
});
try {
  const win = await app.firstWindow();
  win.setDefaultTimeout(8000);
  let loaded = [];
  for (let i = 0; i < 40 && !loaded.length; i++) { await win.waitForTimeout(500); loaded = (await api('/api/ps'))?.models ?? []; }
  check('Ollama was started by the app', existsSync(pidFile));
  check('a model was loaded without opening the assistant', loaded.length === 1, loaded.map((m) => m.name).join());
  await win.getByText('Landing page', { exact: true }).first().click();
  await win.waitForTimeout(500);
  await win.getByRole('button', { name: /create project/i }).click({ timeout: 2000 }).catch(() => {});
  await win.waitForTimeout(1200);
  await win.keyboard.press('Control+i');
  check('assistant is connected', await win.getByTestId('ai-status').filter({ hasText: 'Connected' }).waitFor({ timeout: 5000 }).then(() => true, () => false));
  await win.getByTestId('ai-model-picker').click();
  check('model choice is automatic', (await win.getByTestId('ai-model-auto').getAttribute('aria-selected')) === 'true');
  if (process.env.OUT) await win.screenshot({ path: path.join(process.env.OUT, 'local-ai.png') });
} finally {
  // Playwright also waits for pipes the detached server may hold, so watch the process itself
  const proc = app.process();
  const exited = new Promise((r) => proc.once('exit', () => r(true)));
  void app.close().catch(() => {});
  check('Kinema closes promptly', await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 10_000))]));
  check('Ollama keeps running after Kinema closes', !!(await api('/api/version')));
  if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, 'utf8')));
}
process.exit(failed ? 1 : 0);
