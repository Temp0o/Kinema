// Ways to lose the editor unexpectedly: design links, AI markup React cannot render, late closes, reloads.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/core/fonts/designFonts', () => ({ BUNDLED_FONTS: [], SYSTEM_FONTS: [], findBundledFont: () => undefined, registerBundledFonts: () => {} }));
const files = new Map<string, unknown>();
vi.mock('@/platform', () => ({
  platform: {
    kind: 'web',
    projects: {
      save: async (f: { id: string }) => void files.set(f.id, JSON.parse(JSON.stringify(f))),
      load: async (id: string) => {
        if (!files.has(id)) throw new Error('missing');
        return JSON.parse(JSON.stringify(files.get(id)));
      },
    },
    window: null,
  },
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
let finishThumbnail: () => void = () => {};
vi.mock('@/features/projects/thumbnails', () => ({
  saveProjectThumbnailNow: () => new Promise<void>((r) => (finishThumbnail = r)),
  cancelScheduledThumbnail: () => {},
  resetThumbnailClock: () => {},
  scheduleProjectThumbnail: () => {},
}));

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createDocument, createProjectFile } from '@/core/model/factory';
import { insertSubtree } from '@/core/model/tree';
import { importHtmlAsSubtree } from '@/core/io/htmlImport';

const tick = () => new Promise((r) => setTimeout(r, 0));
/** Fresh modules = a fresh page load (sessionStorage survives, like in the real window). */
async function boot() {
  vi.resetModules();
  const [svc, { useUI }, { useDoc }, restore] = await Promise.all([
    import('@/features/projects/projectService'),
    import('@/core/store/uiStore'),
    import('@/core/store/docStore'),
    import('@/features/projects/sessionRestore'),
  ]);
  return { svc, ui: () => useUI.getState(), doc: () => useDoc.getState(), restore };
}
const newProject = (name: string) => {
  const f = createProjectFile(name, createDocument(name));
  files.set(f.id, f);
  return f.id;
};

beforeEach(() => {
  files.clear();
  sessionStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe('closing a project while its thumbnail renders', () => {
  it('does not close a project opened in the meantime', async () => {
    const { svc, ui } = await boot();
    const [a, b] = [newProject('A'), newProject('B')];
    await svc.openProject(a);
    const closing = svc.closeProject();
    await svc.openProject(b);
    finishThumbnail();
    await closing;
    expect(ui().route).toBe('editor');
    expect(ui().projectId).toBe(b);
  });

  it('saves edits made in the meantime', async () => {
    const { svc, ui, doc } = await boot();
    const a = newProject('A');
    await svc.openProject(a);
    const closing = svc.closeProject();
    doc().mutate('late edit', (d) => void (d.pages[0].name = 'Late'));
    finishThumbnail();
    await closing;
    expect(ui().route).toBe('home');
    expect(JSON.stringify(files.get(a))).toContain('"Late"');
  });
});

describe('session restore', () => {
  it('reopens the project (and page) after a reload, but not after closing it', async () => {
    let app = await boot();
    app.restore.installSessionRestore();
    const a = newProject('A');
    await app.svc.openProject(a);
    const page = app.ui().activePageId;

    app = await boot();
    expect(app.ui().route).toBe('home');
    app.restore.installSessionRestore();
    await app.restore.sessionRestored();
    expect(app.ui()).toMatchObject({ route: 'editor', projectId: a, activePageId: page });

    const closing = app.svc.closeProject();
    finishThumbnail();
    await closing;
    app = await boot();
    app.restore.installSessionRestore();
    await app.restore.sessionRestored();
    expect(app.ui().route).toBe('home');
  });

  it('does not loop when reopening the project kills the window again', async () => {
    let app = await boot();
    app.restore.installSessionRestore();
    await app.svc.openProject(newProject('A'));
    app = await boot();
    app.restore.installSessionRestore();
    await app.restore.sessionRestored(); // …and it dies before being healthy
    app = await boot();
    app.restore.installSessionRestore();
    await app.restore.sessionRestored();
    expect(app.ui().route).toBe('home');
    expect(sessionStorage.getItem('kinema.session')).toBeNull();
  });
});

describe('design content', () => {
  it('links in the window are never followed, also inside shadow roots', async () => {
    const { installLinkGuard } = await import('@/app/linkGuard');
    const off = installLinkGuard();
    const host = document.createElement('div');
    host.innerHTML = '<a href="index.html"><b>x</b></a><svg><a href="index.html"><rect/></a></svg><button>ok</button><span></span>';
    document.body.append(host);
    const sr = host.querySelector('span')!.attachShadow({ mode: 'open' });
    sr.innerHTML = '<a href="index.html">x</a>';
    const click = (el: Element, type = 'click') => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true }));
    expect(click(host.querySelector('b')!)).toBe(false);
    expect(click(host.querySelector('b')!, 'auxclick')).toBe(false);
    expect(click(host.querySelector('rect')!)).toBe(false);
    expect(click(sr.querySelector('a')!)).toBe(false);
    expect(click(host.querySelector('button')!)).toBe(true);
    host.remove();
    off();
  });

  it('every element name a model may write renders on the canvas', async () => {
    const { doc, ui } = await boot();
    const { NodeView } = await import('@/features/canvas/NodeView');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tags =
      'a address area article aside audio base bdo blink blockquote body br button canvas caption center col colgroup datalist dd details dialog dl dt embed fieldset figcaption font form frame frameset h1 head hgroup hr html iframe img input keygen label legend li link map marquee math menu menuitem meta meter nav noembed noframes noscript object ol optgroup option output p param picture plaintext portal pre progress rp rt ruby script search section select slot source span style summary svg table tbody td template textarea th title tr track ul video wbr xmp my-widget'.split(' ');
    const broken: string[] = [];
    for (const tag of tags) {
      const d = createDocument('x');
      const sub = importHtmlAsSubtree(`<${tag}><b>x</b><i>y</i></${tag}>`, { breakpoints: d.breakpoints });
      if (!sub) continue;
      insertSubtree(d, sub, d.pages[0].rootId);
      doc().loadDocument(d);
      ui().set({ activePageId: d.pages[0].id });
      const root = createRoot(document.createElement('div'), { onUncaughtError: () => broken.push(tag) });
      try {
        act(() => root.render(createElement(NodeView, { id: d.pages[0].rootId })));
      } catch {
        broken.push(tag);
      }
      act(() => root.unmount());
    }
    expect([...new Set(broken)]).toEqual([]);
    await tick();
  });
});
