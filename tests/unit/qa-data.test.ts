/** Regressions for the storage, library, export and link findings of the QA pass. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listProjects, loadLibrary, loadProject, writeAtomic, type Notice } from '../../electron/storage';
import { sanitizeFileName } from '../../electron/guards';
import { createDocument, createNode } from '@/core/model/factory';
import { insertNode } from '@/core/model/tree';
import { compileSiteText } from '@/core/export';
import { FileNamer } from '@/core/export/naming';
import { normalizeLinkInput } from '@/core/export/links';
import { fontStack } from '@/core/style/style';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { platform } from '@/platform';
import { addItem, flushLibrary, useLibrary } from '@/features/library/libraryStore';
import { useLibraryItem } from '@/features/library/libraryItems';
import type { KDocument, LibraryItem } from '@/core/model/types';

let dir: string;
let notices: Notice[];
const notify = (n: Notice) => void notices.push(n);
const read = (...p: string[]) => fs.readFile(path.join(dir, ...p), 'utf8');
const write = async (name: string, data: unknown) => {
  await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
  await fs.writeFile(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
};
const copies = async (sub = '') => (await fs.readdir(path.join(dir, sub))).filter((f) => f.includes('.damaged-'));
const project = (name: string) => ({ id: 'p1', name, createdAt: 1, updatedAt: 2, document: { pages: [{ id: 'a' }], nodes: {} } });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kinema-qa-'));
  notices = [];
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe('damaged files', () => {
  it('a damaged library is copied aside and never replaces the good backup', async () => {
    const file = path.join(dir, 'library.json');
    await write('library.json', '{"items":[{"id":"x"');
    await write('library.json.bak', { items: [{ id: 'old' }], folders: [] });
    expect(await loadLibrary(file, notify)).toMatchObject({ items: [{ id: 'old' }] });
    expect(notices).toHaveLength(1);
    expect(await copies()).toHaveLength(1);
    await writeAtomic(file, '{"items":[],"folders":[]}', true);
    expect(await read('library.json.bak')).toContain('old'); // the damaged main did not overwrite it
  });

  it('a damaged library without a backup keeps a copy and says so', async () => {
    await write('library.json', 'nonsense');
    expect(await loadLibrary(path.join(dir, 'library.json'), notify)).toMatchObject({ items: [] });
    expect(notices[0].detail).toContain('.damaged-');
    expect(await read((await copies())[0])).toBe('nonsense');
  });

  it('only a missing library is silently empty; an unreadable one is an error', async () => {
    expect(await loadLibrary(path.join(dir, 'library.json'), notify)).toMatchObject({ items: [] });
    await fs.mkdir(path.join(dir, 'library.json')); // EISDIR, also for root
    await expect(loadLibrary(path.join(dir, 'library.json'), notify)).rejects.toThrow(/can’t read/);
    expect(notices).toHaveLength(0);
  });

  it('an empty project.json falls back to the backup and tells the person', async () => {
    await write('p1/project.json', {});
    await write('p1/project.json.bak', project('Good'));
    expect(await loadProject(path.join(dir, 'p1'), notify)).toMatchObject({ name: 'Good', id: 'p1' });
    expect(notices[0].title).toContain('restored');
    expect(await copies('p1')).toHaveLength(1);
  });

  it('refuses a project with nothing usable, keeping the file', async () => {
    await write('p1/project.json', '{');
    await expect(loadProject(path.join(dir, 'p1'), notify)).rejects.toThrow(/copy is kept/);
    expect(await read('p1/project.json')).toBe('{');
  });

  it('a damaged meta.json does not hide the project', async () => {
    await write('p1/project.json', project('Still here'));
    await write('p1/meta.json', '{"id":');
    expect((await listProjects(dir, notify)).map((m) => m.name)).toEqual(['Still here']);
    expect(JSON.parse(await read('p1/meta.json')).name).toBe('Still here');
    expect(await copies('p1')).toHaveLength(1);
  });
});

describe('library store', () => {
  it('saves nothing over a library it could not read, and retries later', async () => {
    const load = vi.spyOn(platform.library, 'load').mockRejectedValueOnce(new Error('EBUSY'));
    const save = vi.spyOn(platform.library, 'save').mockResolvedValue();
    const item = { id: 'i1', kind: 'style', name: 'S', tags: [], createdAt: 1 } as unknown as LibraryItem;
    expect(await addItem(item)).toBe(false);
    await flushLibrary();
    expect(save).not.toHaveBeenCalled();

    load.mockResolvedValue({ format: 'kinema-library', formatVersion: 1, items: [], folders: [] });
    expect(await addItem(item)).toBe(true);
    save.mockRejectedValueOnce(new Error('disk full'));
    expect(await flushLibrary()).toBe(false);
    expect(await flushLibrary()).toBe(true); // still pending, saved on the next try
    expect(useLibrary.getState().items).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('a component from the library stays freely positioned on a free page', () => {
    const doc = createDocument('T');
    useDoc.getState().loadDocument(doc);
    const root = doc.pages[0].rootId;
    useDoc.getState().mutate('free', (d) => void (d.nodes[root].styles.base = { ...d.nodes[root].styles.base, display: 'block' }));
    useUI.getState().set({ activePageId: doc.pages[0].id, selection: [], breakpoint: 'base', editingComponentId: null });
    const node = createNode('text', { props: { text: 'Saved' } });
    node.parent = null;
    const item = { id: 'c1', kind: 'component', name: 'C', tags: [], createdAt: 1, data: { componentId: 'cmp', name: 'C', rootId: node.id, nodes: { [node.id]: node } } } as unknown as LibraryItem;
    expect(useLibraryItem(item)).toBe(true);
    const d = useDoc.getState().doc;
    const added = d.nodes[d.nodes[root].children[0]];
    expect(added.type).toBe('instance');
    expect(added.styles.base?.position).toBe('absolute');

    const svg = { id: 's1', kind: 'svg', name: 'Mark', tags: [], createdAt: 1, data: { svg: '<svg viewBox="0 0 10 10"/>' } } as unknown as LibraryItem;
    useUI.getState().set({ selection: [] });
    expect(useLibraryItem(svg)).toBe(true);
    const after = useDoc.getState().doc;
    expect(after.nodes[after.nodes[root].children.at(-1)!].styles.base?.position).toBe('absolute');
  });
});

describe('export and links', () => {
  it('turns typed addresses into working links and leaves paths alone', () => {
    const cases: [string, string][] = [
      ['example.com', 'https://example.com'],
      ['www.example.co.uk/path?q=1', 'https://www.example.co.uk/path?q=1'],
      ['localhost:3000', 'http://localhost:3000'],
      ['127.0.0.1/x', 'http://127.0.0.1/x'],
      ['me@example.com', 'mailto:me@example.com'],
    ];
    for (const [typed, href] of cases) expect(normalizeLinkInput(typed)).toBe(href);
    for (const same of ['about.html', 'docs/guide.pdf', './a.b', '/x.io', '#top', '?q=1', 'page:p2', 'mailto:a@b.co', 'tel:+123', 'https://a.io', 'about', ''])
      expect(normalizeLinkInput(same)).toBe(same);
  });

  it('does not emit a form, link or button inside one of its own kind', () => {
    const d = createDocument('T');
    const add = (parent: string, n: ReturnType<typeof createNode>) => (insertNode(d as KDocument, n, parent), n);
    const form = add(d.pages[0].rootId, createNode('box', { tag: 'form' }));
    const inner = add(form.id, createNode('box', { tag: 'form' }));
    add(inner.id, createNode('text', { props: { text: 'x' } }));
    const link = add(d.pages[0].rootId, createNode('box', { tag: 'a' }));
    add(link.id, createNode('link', { props: { text: 'n', href: '#a' } }));
    const site = compileSiteText(d);
    const html = site.files.find((f) => f.path === site.entry)!.data as string;
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(html.match(/<a[ >]/g)).toHaveLength(1);
  });

  it('quotes a family with an apostrophe so the CSS stays balanced', () => {
    expect(fontStack("My Font's").startsWith('"My Font\'s", ')).toBe(true);
    expect(fontStack('Open Sans').startsWith("'Open Sans', ")).toBe(true);
  });

  it('embeds an uploaded font whose name has an apostrophe', () => {
    const d = createDocument('T');
    d.assets.f = { id: 'f', kind: 'font', name: 'mine.woff2', mime: 'font/woff2', path: 'assets/mine.woff2', size: 1, createdAt: 1, fontFamily: "My Font's" };
    insertNode(d as KDocument, createNode('text', { props: { text: 'x' }, styles: { 'font-family': fontStack("My Font's") } }), d.pages[0].rootId);
    const css = compileSiteText(d).files.find((f) => f.path.endsWith('.css'))!.data as string;
    expect(css).toMatch(/@font-face[^}]*mine[^}]*\.woff2/);
  });

  it('never produces a file name Windows reserves', () => {
    expect(new FileNamer().take('con', '.html')).toBe('con-page.html');
    expect(sanitizeFileName('aux.png')).toBe('aux_.png');
    expect(sanitizeFileName('console.png')).toBe('console.png');
  });
});
