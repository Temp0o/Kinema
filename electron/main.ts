/**
 * Kinema — Electron main process.
 *
 * Responsibilities: window lifecycle, local project/library storage under
 * Documents/Kinema, the `kasset://` protocol for project assets, file dialogs,
 * and an HTTP bridge so the renderer can talk to local AI servers (Ollama)
 * without CORS restrictions.
 */
import { app, BrowserWindow, screen, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell } from 'electron';
import { promises as fs, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assetRel, checkHttpUrl, isHtmlEntry, isSafeId, isServableProjectPath, sanitizeFileName, safeJoin, validateOutFiles } from './guards';
import { hardwareInfo, startOllama } from './localAi';
import { listProjects, loadLibrary, loadProject, writeAtomic, type Meta, type Notice } from './storage';
import { registerUpdater } from './updater';

const isDev = !!process.env.VITE_DEV_SERVER_URL;

protocol.registerSchemesAsPrivileged([
  { scheme: 'kasset', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: false } },
]);

// ─── Paths ──────────────────────────────────────────────────────────────────

function dataRoot(): string {
  return process.env.KINEMA_DATA_DIR || path.join(app.getPath('documents'), 'Kinema');
}
const projectsDir = () => path.join(dataRoot(), 'Projects');
const libraryDir = () => path.join(dataRoot(), 'Library');
const previewDir = () => path.join(app.getPath('temp'), 'kinema-preview');

function projectDir(id: string): string {
  if (!isSafeId(id)) throw new Error('Invalid project id');
  return path.join(projectsDir(), id);
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', json: 'application/json', zip: 'application/zip', html: 'text/html',
  kinema: 'application/zip', kinemalib: 'application/zip',
};
const mimeOf = (name: string) => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

// ─── Window ─────────────────────────────────────────────────────────────────

let win: BrowserWindow | null = null;

const THEME_COLORS = {
  dark: { color: '#0d0d12', symbolColor: '#c9c9d6' },
  light: { color: '#f4f4f8', symbolColor: '#2a2a35' },
};

// ─── Window state (size/position/maximized remembered between launches) ─────
interface WinState { x?: number; y?: number; width: number; height: number; maximized?: boolean }
const winStateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function loadWinState(): WinState {
  const def: WinState = { width: 1480, height: 920 };
  try {
    const s = JSON.parse(readFileSync(winStateFile(), 'utf8')) as WinState;
    if (!(s.width >= 800 && s.height >= 500)) return def;
    // keep the window on a connected display
    if (s.x != null && s.y != null) {
      const area = screen.getDisplayMatching({ x: s.x, y: s.y, width: s.width, height: s.height }).workArea;
      const visible = s.x < area.x + area.width - 80 && s.x + s.width > area.x + 80 && s.y >= area.y - 10 && s.y < area.y + area.height - 80;
      if (!visible) return { width: Math.min(s.width, area.width), height: Math.min(s.height, area.height), maximized: s.maximized };
    }
    return s;
  } catch {
    return def;
  }
}
let winStateTimer: ReturnType<typeof setTimeout> | null = null;
function saveWinState() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  const b = win.isMaximized() ? win.getNormalBounds() : win.getBounds();
  const state: WinState = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() };
  void writeAtomic(winStateFile(), JSON.stringify(state)).catch(() => {});
}
function scheduleWinState() {
  if (winStateTimer) clearTimeout(winStateTimer);
  winStateTimer = setTimeout(saveWinState, 400);
}

// ─── Opening .kinema files (Explorer double-click / "Open with") ───────────────
const pendingOpen: string[] = [];
function kinemaPathsFrom(argv: string[]): string[] {
  return argv.slice(1).filter((a) => /\.kinema$/i.test(a) && !a.startsWith('-') && existsSync(a));
}
async function deliverOpenFiles() {
  if (!win || win.isDestroyed() || !rendererReady) return;
  while (pendingOpen.length) {
    const file = pendingOpen.shift()!;
    try {
      const st = await fs.stat(file);
      if (st.size > 512 * 1024 * 1024) continue; // refuse absurd files
      const data = new Uint8Array(await fs.readFile(file));
      win.webContents.send('app:open-file', { name: path.basename(file), data });
    } catch {
      /* unreadable: ignore */
    }
  }
}
let rendererReady = false;
let closeConfirmed = false;
let installPostponed = () => {};

// ─── Messages about files that could not be read ──────────────────────────────
const pendingNotices: Notice[] = [];
const sentNotices = new Set<string>();
function deliverNotices() {
  if (!win || win.isDestroyed() || !rendererReady) return;
  for (const n of pendingNotices.splice(0)) win.webContents.send('app:notice', n);
}
function notify(notice: Notice) {
  if (sentNotices.has(notice.detail)) return;
  sentNotices.add(notice.detail);
  console.warn(`[kinema] ${notice.title}: ${notice.detail}`);
  pendingNotices.push(notice);
  deliverNotices();
}

// ─── Closing ────────────────────────────────────────────────────────────────
/** Ask the editor to save. false = it could not, null = it did not answer in time. */
function askToSave(target: BrowserWindow): Promise<boolean | null> {
  return new Promise((resolve) => {
    const done = (saved: boolean | null) => {
      clearTimeout(timer);
      ipcMain.removeListener('app:ready-to-close', onReply);
      resolve(saved);
    };
    const onReply = (e: Electron.IpcMainEvent, saved: unknown) => {
      if (e.sender === target.webContents) done(saved !== false);
    };
    const timer = setTimeout(() => done(null), 8000);
    ipcMain.on('app:ready-to-close', onReply);
    target.webContents.send('app:before-close');
  });
}

/** Unsaved work is only thrown away when the person says so, and the window never traps them. */
async function confirmDiscard(target: BrowserWindow, timedOut: boolean): Promise<boolean> {
  const { response } = await dialog.showMessageBox(target, {
    type: 'warning',
    message: timedOut ? 'Kinema has not finished saving' : 'Your latest changes could not be saved',
    detail: `If you close now, they will be lost. Keep Kinema open to try again, and check that the disk is not full and that Kinema may write to:\n${dataRoot()}`,
    buttons: ['Keep Kinema open', 'Close without saving'],
    defaultId: 0,
    cancelId: 0,
  });
  return response === 1;
}

function reloadWindow() {
  rendererReady = false; // files opened meanwhile wait for the new page
  win?.webContents.reload();
}

// A dead renderer leaves an empty window. Reload it (the renderer reopens the project that was open);
// if it keeps dying, ask instead of looping.
let crashes: number[] = [];
async function onRendererGone(reason: string) {
  rendererReady = false;
  if (reason === 'clean-exit' || !win || win.isDestroyed()) return;
  console.error(`[kinema] renderer gone: ${reason}`);
  const now = Date.now();
  crashes = [...crashes.filter((t) => now - t < 60_000), now];
  if (crashes.length > 3) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'error',
      message: 'Kinema keeps stopping unexpectedly',
      detail: 'Your projects are saved automatically.',
      buttons: ['Reload', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 1) return app.quit();
    crashes = [];
  }
  reloadWindow();
}

function createWindow() {
  const ws = loadWinState();
  win = new BrowserWindow({
    width: ws.width,
    height: ws.height,
    ...(ws.x != null && ws.y != null ? { x: ws.x, y: ws.y } : {}),
    minWidth: 1100,
    minHeight: 680,
    show: false,
    backgroundColor: '#0d0d12',
    title: 'Kinema',
    titleBarStyle: 'hidden',
    ...(process.platform !== 'darwin' ? { titleBarOverlay: { ...THEME_COLORS.dark, height: 40 } } : { trafficLightPosition: { x: 14, y: 13 } }),
    icon: path.join(__dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    if (ws.maximized) win?.maximize();
    win?.show();
  });
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize'] as const) win.on(ev as 'resize', scheduleWinState);
  // Let the renderer finish saving before the window closes.
  let closing = false;
  win.on('close', (e) => {
    saveWinState();
    if (closeConfirmed || !rendererReady || !win || win.webContents.isCrashed()) return;
    e.preventDefault();
    if (closing) return;
    closing = true;
    const target = win;
    void (async () => {
      const saved = await askToSave(target);
      if (!saved && !(await confirmDiscard(target, saved === null))) return installPostponed();
      closeConfirmed = true;
      target.close();
    })().finally(() => (closing = false));
  });
  // No camera/mic/geolocation/notification prompts, ever (the clipboard is all the editor needs); no <webview>.
  const OK_PERMS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  win.webContents.session.setPermissionRequestHandler((_wc, perm, cb) => cb(OK_PERMS.has(perm)));
  win.webContents.session.setPermissionCheckHandler((_wc, perm) => OK_PERMS.has(perm));
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  win.webContents.on('render-process-gone', (_e, d) => void onRendererGone(d.reason));
  win.on('closed', () => {
    win = null;
    rendererReady = false;
    closeConfirmed = false;
  });

  // Never navigate the editor window away; open http(s) links externally.
  win.webContents.on('will-navigate', (e, url) => {
    if (isDev && url.startsWith(process.env.VITE_DEV_SERVER_URL!)) return;
    e.preventDefault();
  });
  // Embedded frames (Preview, template thumbnails) only ever show srcdoc/blob pages; a relative link in
  // one resolves to our own index.html and would load the app inside the frame.
  win.webContents.on('will-frame-navigate', (e) => {
    if (!e.isMainFrame && !/^(about:(srcdoc|blank)([?#]|$)|blob:)/i.test(e.url)) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (isDev) win.loadURL(process.env.VITE_DEV_SERVER_URL!);
  else win.loadFile(path.join(__dirname, '../dist/index.html'));
}

// ─── IPC: projects ──────────────────────────────────────────────────────────

/** IPC is only honoured from the editor window's top-level frame (never from embedded preview frames). */
function fromEditor(e: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }): boolean {
  return !!win && e.sender === win.webContents && (!e.senderFrame || e.senderFrame === win.webContents.mainFrame);
}

function registerIpc() {
  ipcMain.on('app:renderer-ready', () => {
    rendererReady = true;
    deliverNotices();
    void deliverOpenFiles();
  });
  const handle = (ch: string, fn: (e: Electron.IpcMainInvokeEvent, ...a: any[]) => unknown) =>
    ipcMain.handle(ch, (e, ...a) => {
      if (!fromEditor(e)) throw new Error('Blocked IPC sender');
      return fn(e, ...a);
    });
  const on = (ch: string, fn: (e: Electron.IpcMainEvent, ...a: any[]) => void) =>
    ipcMain.on(ch, (e, ...a) => {
      if (fromEditor(e)) fn(e, ...a);
    });
  const ipc = { handle, on };

  ipc.handle('app:dataLocation', () => dataRoot());

  ipc.handle('projects:list', async () => {
    await fs.mkdir(projectsDir(), { recursive: true });
    const metas = await listProjects(projectsDir(), notify);
    for (const meta of metas) {
      if (existsSync(path.join(projectsDir(), meta.id, 'thumbnail.png'))) meta.thumbnail = `kasset://${meta.id}/thumbnail.png?v=${meta.updatedAt}`;
    }
    return metas;
  });

  ipc.handle('projects:load', (_e, id: string) => loadProject(projectDir(id), notify));

  ipc.handle('projects:save', async (_e, file: { id: string; name: string; createdAt: number; updatedAt: number; document: { pages: unknown[] } }) => {
    if (!file || typeof file !== 'object' || !file.document || !Array.isArray(file.document.pages)) throw new Error('Invalid project file');
    const dir = projectDir(file.id);
    await writeAtomic(path.join(dir, 'project.json'), JSON.stringify(file), true);
    const meta: Meta = { id: file.id, name: String(file.name ?? ''), createdAt: Number(file.createdAt) || Date.now(), updatedAt: Number(file.updatedAt) || Date.now(), pageCount: file.document.pages.length };
    await writeAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta));
  });

  ipc.handle('projects:remove', async (_e, id: string) => {
    const dir = projectDir(id);
    // Move to a trash folder instead of hard delete, so mistakes are recoverable.
    const trash = path.join(dataRoot(), '.trash');
    await fs.mkdir(trash, { recursive: true });
    if (existsSync(dir)) await fs.rename(dir, path.join(trash, `${id}-${Date.now()}`));
  });

  ipc.handle('projects:thumbnail', async (_e, id: string, dataUrl: string) => {
    const m = typeof dataUrl === 'string' && dataUrl.length < 8_000_000 ? /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl) : null;
    if (!m) return;
    // A late thumbnail for a project that was just deleted must not resurrect its folder.
    if (!existsSync(path.join(projectDir(id), 'project.json'))) return;
    await writeAtomic(path.join(projectDir(id), 'thumbnail.png'), Buffer.from(m[1], 'base64'));
  });

  // ─── assets ───────────────────────────────────────────────────────────────
  ipc.handle('assets:write', async (_e, projectId: string, fileName: string, data: Uint8Array) => {
    const rel = `assets/${sanitizeFileName(fileName)}`;
    if (!(data instanceof Uint8Array)) throw new Error('Invalid asset data');
    await writeAtomic(safeJoin(projectDir(projectId), rel), data);
    return rel;
  });
  ipc.handle('assets:read', async (_e, projectId: string, rel: string) => {
    return new Uint8Array(await fs.readFile(safeJoin(projectDir(projectId), assetRel(rel))));
  });
  ipc.handle('assets:remove', async (_e, projectId: string, rel: string) => {
    await fs.rm(safeJoin(projectDir(projectId), assetRel(rel)), { force: true });
  });
  ipc.handle('assets:copyAll', async (_e, from: string, to: string) => {
    const src = path.join(projectDir(from), 'assets');
    if (!existsSync(src)) return;
    await fs.cp(src, path.join(projectDir(to), 'assets'), { recursive: true });
    const thumb = path.join(projectDir(from), 'thumbnail.png');
    if (existsSync(thumb)) await fs.copyFile(thumb, path.join(projectDir(to), 'thumbnail.png'));
  });

  // ─── library ──────────────────────────────────────────────────────────────
  ipc.handle('library:load', () => loadLibrary(path.join(libraryDir(), 'library.json'), notify));
  ipc.handle('library:save', async (_e, data: unknown) => {
    await writeAtomic(path.join(libraryDir(), 'library.json'), JSON.stringify(data), true);
  });

  // ─── HTTP bridge (local AI) ───────────────────────────────────────────────
  const inflight = new Map<string, AbortController>();
  ipc.on('http:abort', (_e, id: string) => inflight.get(id)?.abort());
  ipc.handle(
    'http:request',
    async (e, id: string, req: { url: string; method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }, stream: boolean) => {
      if (!req || typeof id !== 'string') throw new Error('Invalid request');
      // Local AI servers only (loopback / LAN); see electron/guards.ts for the policy.
      const denied = checkHttpUrl(req.url, (process.env.KINEMA_HTTP_ALLOW ?? '').split(','));
      if (denied) throw new Error(denied);
      const ctrl = new AbortController();
      inflight.set(id, ctrl);
      const timer = req.timeoutMs ? setTimeout(() => ctrl.abort(), req.timeoutMs) : null;
      try {
        const res = await fetch(req.url, {
          method: ['GET', 'POST', 'DELETE'].includes(req.method ?? '') ? req.method : 'GET',
          headers: req.headers,
          body: req.body,
          signal: ctrl.signal,
          redirect: 'error', // a redirect could leave the local network
        });
        if (timer) clearTimeout(timer);
        if (stream && res.body) {
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!e.sender.isDestroyed()) e.sender.send(`http:chunk:${id}`, dec.decode(value, { stream: true }));
          }
          // the reply to this call can overtake chunks still on their way: mark where they end
          if (!e.sender.isDestroyed()) e.sender.send(`http:chunk:${id}`, null);
          return { ok: res.ok, status: res.status, text: '' };
        }
        return { ok: res.ok, status: res.status, text: await res.text() };
      } catch (err) {
        if (ctrl.signal.aborted) throw new Error('aborted');
        throw new Error(err instanceof Error ? err.message : String(err));
      } finally {
        if (timer) clearTimeout(timer);
        inflight.delete(id);
      }
    },
  );

  // ─── local AI ─────────────────────────────────────────────────────────────
  ipc.handle('app:start-ollama', () => startOllama());
  ipc.handle('app:hardware', () => hardwareInfo());

  // ─── files ────────────────────────────────────────────────────────────────
  ipc.handle('files:saveAs', async (_e, opts: { suggestedName: string; data: Uint8Array | string; filters?: { name: string; extensions: string[] }[] }) => {
    const res = await dialog.showSaveDialog(win!, { defaultPath: path.join(app.getPath('documents'), sanitizeFileName(opts.suggestedName)), filters: opts.filters });
    if (res.canceled || !res.filePath) return null;
    await fs.writeFile(res.filePath, typeof opts.data === 'string' ? opts.data : Buffer.from(opts.data));
    return res.filePath;
  });

  ipc.handle('files:saveFolder', async (_e, opts: { suggestedName: string; files: { path: string; data: Uint8Array | string }[] }) => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Choose export location',
      buttonLabel: 'Export here',
      defaultPath: app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    let dir = path.join(res.filePaths[0], sanitizeFileName(opts.suggestedName));
    let n = 2;
    while (existsSync(dir)) dir = path.join(res.filePaths[0], `${sanitizeFileName(opts.suggestedName)}-${n++}`);
    const files = validateOutFiles(dir, opts.files); // validate everything before writing anything
    for (const f of files) {
      await fs.mkdir(path.dirname(f.target), { recursive: true });
      await fs.writeFile(f.target, f.data);
    }
    shell.showItemInFolder(files[0]?.target ?? dir);
    return dir;
  });

  ipc.handle('files:open', async (_e, opts: { accept?: string[]; multiple?: boolean }) => {
    const exts = (opts.accept ?? []).filter((a) => !a.includes('/'));
    const res = await dialog.showOpenDialog(win!, {
      properties: opts.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: exts.length ? [{ name: 'Supported files', extensions: exts }] : undefined,
    });
    if (res.canceled) return [];
    return Promise.all(
      res.filePaths.map(async (p) => ({ name: path.basename(p), mime: mimeOf(p), data: new Uint8Array(await fs.readFile(p)) })),
    );
  });

  ipc.handle('files:openInBrowser', async (_e, files: { path: string; data: Uint8Array | string }[], entry: string) => {
    const dir = path.join(previewDir(), `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const out = validateOutFiles(dir, files);
    // Only html documents may be handed to the OS opener (never an executable the export happens to contain).
    if (typeof entry !== 'string' || !isHtmlEntry(entry)) throw new Error('Preview entry must be an html file');
    const entryTarget = safeJoin(dir, entry);
    for (const f of out) {
      await fs.mkdir(path.dirname(f.target), { recursive: true });
      await fs.writeFile(f.target, f.data);
    }
    await shell.openExternal(pathToFileURL(entryTarget).href);
  });

  ipc.handle('files:openExternal', async (_e, url: string) => {
    if (typeof url === 'string' && url.length < 4096 && /^(https?:|mailto:)/i.test(url)) await shell.openExternal(url);
  });

  // ─── window ───────────────────────────────────────────────────────────────
  ipc.on('window:minimize', () => win?.minimize());
  ipc.on('window:toggleMaximize', () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()));
  ipc.on('window:close', () => win?.close());
  ipc.on('window:reload', reloadWindow);
  ipc.on('window:setTheme', (_e, theme: 'dark' | 'light') => {
    nativeTheme.themeSource = theme;
    if (process.platform !== 'darwin') win?.setTitleBarOverlay?.({ ...THEME_COLORS[theme], height: 40 });
    win?.setBackgroundColor(theme === 'dark' ? '#0d0d12' : '#f4f4f8');
  });

  // ─── in-app updates ───────────────────────────────────────────────────────
  installPostponed = registerUpdater({ handle: ipc.handle, getWindow: () => win }).installPostponed;
}

// ─── App lifecycle ──────────────────────────────────────────────────────────

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  pendingOpen.push(...kinemaPathsFrom(process.argv));
  app.on('open-file', (e, file) => {
    e.preventDefault();
    if (/\.kinema$/i.test(file)) {
      pendingOpen.push(file);
      void deliverOpenFiles();
    }
  });
  app.on('second-instance', (_e, argv) => {
    pendingOpen.push(...kinemaPathsFrom(argv));
    void deliverOpenFiles();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    protocol.handle('kasset', async (request) => {
      try {
        const url = new URL(request.url);
        const projectId = decodeURIComponent(url.hostname);
        const rel = decodeURIComponent(url.pathname.replace(/^\//, ''));
        // Only assets and the thumbnail are served, never project.json / meta.json.
        if (!isServableProjectPath(rel)) return new Response('Not found', { status: 404 });
        const file = safeJoin(projectDir(projectId), rel);
        const res = await net.fetch(pathToFileURL(file).href);
        const headers = new Headers(res.headers);
        headers.set('content-type', mimeOf(file));
        headers.set('cache-control', 'no-cache');
        headers.set('x-content-type-options', 'nosniff');
        // An uploaded SVG opened as a document must not be able to run anything.
        headers.set('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
        headers.set('access-control-allow-origin', '*');
        return new Response(res.body, { status: res.status, headers });
      } catch {
        return new Response('Not found', { status: 404 });
      }
    });

    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }

    registerIpc();
    // The window must open even when the data folder can't be used: it is where that gets explained.
    let storageProblem = '';
    try {
      await fs.mkdir(projectsDir(), { recursive: true });
      await fs.mkdir(libraryDir(), { recursive: true });
    } catch (err) {
      storageProblem = (err as Error).message;
    }
    fs.rm(previewDir(), { recursive: true, force: true }).catch(() => {});
    createWindow();
    if (storageProblem && win) {
      void dialog.showMessageBox(win, {
        type: 'error',
        message: 'Kinema can’t use its data folder',
        detail: `Projects can’t be saved or opened until this is fixed:\n${dataRoot()}\n\nMake sure the drive or synced folder is available and that nothing with that name is a file. On Windows, “Controlled folder access” (Windows Security, Ransomware protection) may be blocking Kinema: allow it there. Then restart Kinema.\n\n${storageProblem}`,
        buttons: ['OK'],
      });
    }

    if (isDev || process.env.KINEMA_DEVTOOLS) {
      win?.webContents.on('before-input-event', (_e, input) => {
        if (input.type === 'keyDown' && input.key === 'F12') win?.webContents.toggleDevTools();
      });
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}
