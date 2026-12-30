/**
 * Reading and writing the files in the data folder. One rule above all: a file Kinema can't read
 * is never destroyed. A damaged one is kept as a dated copy, the previous good save (`.bak`) is
 * preferred, and a file that is merely locked is left alone. Electron-free, so it is unit-tested.
 */
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { isSafeId } from './guards';

export interface Notice {
  title: string;
  detail: string;
}
export type Notify = (notice: Notice) => void;

export interface Meta {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  thumbnail?: string;
  pageCount?: number;
}

const code = (err: unknown) => (err as NodeJS.ErrnoException).code ?? '';

/** Antivirus, indexing and sync tools lock files for a moment (mostly on Windows). */
const TRANSIENT = new Set(['EBUSY', 'EACCES', 'EPERM', 'EMFILE']);
const RETRY_DELAYS = [50, 150, 300, 500];

export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= RETRY_DELAYS.length || !TRANSIENT.has(code(err))) throw err;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[i]));
    }
  }
}

// ─── Writing ────────────────────────────────────────────────────────────────

// Writes to one file are serialised so a slow older write can never land after a newer one.
const writeQueues = new Map<string, Promise<unknown>>();
/** Files found damaged: the next write must not copy them over the good `.bak`. */
const damaged = new Set<string>();

export function writeAtomic(file: string, data: string | Uint8Array, keepBackup = false): Promise<void> {
  const run = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      const fh = await fs.open(tmp, 'w');
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      // Keep the last good copy so a corrupted write can be recovered from.
      if (keepBackup && !damaged.has(file)) await fs.copyFile(file, `${file}.bak`).catch(() => {});
      await withRetry(() => fs.rename(tmp, file));
      damaged.delete(file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  };
  const prev = writeQueues.get(file) ?? Promise.resolve();
  const next = prev.then(run, run);
  const tail = next.catch(() => {});
  writeQueues.set(file, tail);
  void tail.then(() => writeQueues.get(file) === tail && writeQueues.delete(file));
  return next;
}

// ─── Reading ────────────────────────────────────────────────────────────────

type Read = { state: 'ok' | 'damaged'; value: unknown } | { state: 'missing' };

/** Throws only when the file is there but cannot be read (locked, no permission, bad disk). */
async function readJsonFile(file: string, complete: (v: unknown) => boolean): Promise<Read> {
  let text: string;
  try {
    text = await withRetry(() => fs.readFile(file, 'utf8'));
  } catch (err) {
    if (code(err) === 'ENOENT') return { state: 'missing' };
    throw new Error(
      `Kinema can’t read ${file} (${code(err) || String(err)}). Another program, such as antivirus or a sync tool, may be using it. Nothing was changed: try again in a moment.`,
    );
  }
  try {
    const value: unknown = JSON.parse(text);
    return { state: complete(value) ? 'ok' : 'damaged', value };
  } catch {
    return { state: 'damaged', value: undefined };
  }
}

/** Copy a damaged file aside, named after when it was last written (so it is only copied once). */
async function keepCopy(file: string): Promise<string> {
  const { mtime } = await fs.stat(file);
  const copy = `${file}.damaged-${mtime.toISOString().replace(/[:.]/g, '-')}`;
  await fs.copyFile(file, copy, constants.COPYFILE_EXCL).catch((err) => {
    if (code(err) !== 'EEXIST') throw err;
  });
  return copy;
}

interface Loaded {
  /** undefined: there are files, but nothing in them can be used */
  value: unknown;
  fromBackup: boolean;
  /** where the damaged file was copied to */
  copy?: string;
}

/**
 * `file`, else its `.bak`. `complete` is what a healthy file looks like; `usable` is the least
 * that is still worth opening when there is no healthy copy. null = neither file exists.
 */
export async function loadWithBackup(file: string, complete: (v: unknown) => boolean, usable = complete): Promise<Loaded | null> {
  // A save sent just before a window reload must land before the new page reads the file.
  await writeQueues.get(file);
  const main = await readJsonFile(file, complete);
  if (main.state === 'ok') return { value: main.value, fromBackup: false };
  const bak = await readJsonFile(`${file}.bak`, complete);
  let copy: string | undefined;
  if (main.state === 'damaged') {
    copy = await keepCopy(file);
    damaged.add(file);
  }
  if (bak.state === 'ok') return { value: bak.value, fromBackup: true, copy };
  if (main.state === 'damaged' && usable(main.value)) return { value: main.value, fromBackup: false, copy };
  if (bak.state === 'damaged') {
    const bakCopy = await keepCopy(`${file}.bak`);
    if (usable(bak.value)) return { value: bak.value, fromBackup: true, copy: copy ?? bakCopy };
    copy ??= bakCopy;
  }
  return main.state === 'missing' && bak.state === 'missing' ? null : { value: undefined, fromBackup: false, copy };
}

// ─── Projects ───────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const usableProject = (v: unknown) => isObject(v) && isObject(v.document);
const completeProject = (v: unknown) => usableProject(v) && Array.isArray((v as any).document.pages) && isObject((v as any).document.nodes);
const isMeta = (v: unknown) => isObject(v) && typeof v.id === 'string' && typeof v.name === 'string';

export async function loadProject(dir: string, notify: Notify): Promise<Record<string, any>> {
  const file = path.join(dir, 'project.json');
  const loaded = await loadWithBackup(file, completeProject, usableProject);
  if (!loaded) throw new Error('This project’s file is missing.');
  const { value, fromBackup, copy } = loaded;
  if (!isObject(value)) throw new Error(`The project file is damaged and there is no good earlier save. A copy is kept at ${copy}.`);
  if (fromBackup) {
    notify({
      title: `“${value.name}” was restored from its previous save`,
      detail: `The latest project file was ${copy ? `damaged. It is kept at ${copy}` : 'missing'}. Check that your last changes are there.`,
    });
  }
  // the folder is the identity: saving must go back where the project was read from
  return { ...value, id: path.basename(dir) };
}

/** Metadata for a project whose meta.json is missing or damaged, rebuilt from the project itself. */
async function rebuildMeta(dir: string, notify: Notify, canRepair: boolean): Promise<Meta | null> {
  const loaded = await loadWithBackup(path.join(dir, 'project.json'), completeProject, usableProject);
  if (!loaded) return null; // an empty or half-deleted folder
  const file = loaded.value;
  if (!isObject(file)) {
    notify({ title: 'A project can’t be opened', detail: `Its files are damaged. Nothing was deleted: copies are kept in ${dir}.` });
    return null;
  }
  const meta: Meta = {
    id: path.basename(dir),
    name: typeof file.name === 'string' ? file.name : 'Recovered project',
    createdAt: Number(file.createdAt) || Date.now(),
    updatedAt: Number(file.updatedAt) || Date.now(),
    pageCount: Array.isArray(file.document.pages) ? file.document.pages.length : 1,
  };
  if (canRepair) {
    const metaFile = path.join(dir, 'meta.json');
    await keepCopy(metaFile).catch(() => {}); // nothing to keep when it is missing
    await writeAtomic(metaFile, JSON.stringify(meta)).catch(() => {});
  }
  return meta;
}

export async function listProjects(projectsDir: string, notify: Notify): Promise<Meta[]> {
  const entries = await fs.readdir(projectsDir, { withFileTypes: true });
  const metas: Meta[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !isSafeId(e.name)) continue;
    const dir = path.join(projectsDir, e.name);
    try {
      let read: Read | null = null;
      try {
        read = await readJsonFile(path.join(dir, 'meta.json'), isMeta);
      } catch {
        /* locked: describe it from the project instead, and leave the file alone */
      }
      const meta = read?.state === 'ok' ? (read.value as Meta) : await rebuildMeta(dir, notify, !!read);
      if (meta) metas.push({ ...meta, id: e.name });
    } catch (err) {
      notify({ title: 'A project can’t be read right now', detail: (err as Error).message });
    }
  }
  return metas.sort((a, b) => b.updatedAt - a.updatedAt);
}

// ─── Library ────────────────────────────────────────────────────────────────

const completeLibrary = (v: unknown) => isObject(v) && Array.isArray(v.items);

export async function loadLibrary(file: string, notify: Notify): Promise<unknown> {
  const empty = { format: 'kinema-library', formatVersion: 1, items: [], folders: [] };
  const loaded = await loadWithBackup(file, completeLibrary);
  if (!loaded) return empty;
  const { value, fromBackup, copy } = loaded;
  if (value === undefined) {
    notify({ title: 'Your library file is damaged', detail: `Kinema started an empty library. The damaged file is kept at ${copy}.` });
    return empty;
  }
  if (fromBackup) {
    notify({
      title: 'Your library was restored from its previous save',
      detail: `The latest library file was ${copy ? `damaged. It is kept at ${copy}` : 'missing'}.`,
    });
  }
  return value;
}
