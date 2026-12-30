// Panel fields and motion: autosave after transactions, and token references.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/core/fonts/designFonts', () => ({ BUNDLED_FONTS: [], SYSTEM_FONTS: [], findBundledFont: () => undefined, registerBundledFonts: () => {} }));
const saves: { document: { settings: { title: string } } }[] = [];
const files = new Map<string, unknown>();
vi.mock('@/platform', () => ({
  platform: {
    kind: 'web',
    projects: {
      save: async (f: { id: string; document: { settings: { title: string } } }) => {
        const copy = JSON.parse(JSON.stringify(f));
        saves.push(copy);
        files.set(f.id, copy);
      },
      load: async (id: string) => JSON.parse(JSON.stringify(files.get(id))),
    },
    window: null,
  },
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() }) }));
vi.mock('@/features/projects/thumbnails', () => ({
  saveProjectThumbnailNow: async () => {},
  cancelScheduledThumbnail: () => {},
  resetThumbnailClock: () => {},
  scheduleProjectThumbnail: () => {},
}));

import { createDocument, createProjectFile } from '@/core/model/factory';
import { docApi, useDoc } from '@/core/store/docStore';
import { installAutosave, openProject } from '@/features/projects/projectService';
import { inlineTokenRefs, renameTokenRefs } from '@/core/style/tokenRefs';

const title = () => docApi.doc.settings.title;
const setTitle = (v: string) => docApi.mutate('Title', (d) => void (d.settings.title = v));
const lastSaved = () => saves.at(-1)?.document.settings.title;
const wait = () => vi.advanceTimersByTimeAsync(3000);

describe('autosave and transactions', () => {
  let uninstall: () => void;
  beforeEach(async () => {
    const file = createProjectFile('QA', createDocument('start'));
    files.set(file.id, file);
    await openProject(file.id);
    vi.useFakeTimers();
    saves.length = 0;
    uninstall = installAutosave();
  });
  afterEach(() => {
    uninstall();
    vi.useRealTimers();
  });

  it('saves a committed transaction (drag, scrub, colour drag)', async () => {
    docApi.begin('Move');
    setTitle('a');
    setTitle('b');
    await wait();
    expect(saves).toHaveLength(0); // never mid-gesture
    docApi.commit();
    await wait();
    expect(saves).toHaveLength(1);
    expect(lastSaved()).toBe('b');
  });

  it('adds no history and no save when a transaction ends where it began', async () => {
    const steps = useDoc.getState().past.length;
    docApi.begin('Move');
    setTitle('away');
    setTitle('start');
    docApi.commit();
    await wait();
    expect(useDoc.getState().past).toHaveLength(steps);
    expect(saves).toHaveLength(0);
    expect(useDoc.getState().revision).toBe(useDoc.getState().savedRevision);
  });

  it('does not save after a cancelled transaction on a saved document', async () => {
    docApi.begin('Move');
    setTitle('away');
    docApi.cancel();
    await wait();
    expect(title()).toBe('start');
    expect(saves).toHaveLength(0);
  });

  it('still saves an earlier edit when a later transaction is cancelled', async () => {
    setTitle('edited');
    docApi.begin('Move');
    setTitle('away');
    docApi.cancel();
    await wait();
    expect(lastSaved()).toBe('edited');
  });

  it('writes again when a save ran while the cancelled transaction was open', async () => {
    docApi.begin('Move');
    setTitle('mid');
    const mid = useDoc.getState().revision;
    useDoc.getState().markSaved(mid); // e.g. Ctrl+S during a drag
    docApi.cancel();
    await wait();
    expect(lastSaved()).toBe('start');
  });

  it('saves undo and redo', async () => {
    docApi.begin('Move');
    setTitle('moved');
    docApi.commit();
    await wait();
    useDoc.getState().undo();
    await wait();
    expect(lastSaved()).toBe('start');
    useDoc.getState().redo();
    await wait();
    expect(lastSaved()).toBe('moved');
  });
});

describe('token references', () => {
  const withRefs = () => {
    const d = createDocument('tokens');
    const root = Object.values(d.nodes)[0];
    root.styles.base = { ...root.styles.base, color: 'var(--k-brand, rgb(0, 0, 0))', background: 'var(--k-brand-dark)' };
    root.props.text = '<span style="color: var(--k-brand)">hi</span>';
    root.props.svg = '<svg><path fill="var( --k-brand )"/></svg>';
    root.animations = [
      { id: 'a', name: 'a', trigger: 'load', duration: 1, delay: 0, easing: 'linear', iterations: 1, direction: 'normal', fill: 'both', keyframes: [{ id: 'k', offset: 0, values: { color: 'var(--k-brand)' } }] },
    ] as never;
    d.settings.customCss = '.x { border-color: var(--k-brand) }';
    return { d, root };
  };

  it('renames every reference and leaves longer names alone', () => {
    const { d, root } = withRefs();
    expect(renameTokenRefs(d, 'brand', 'accent')).toBe(5);
    expect(JSON.stringify(d)).not.toMatch(/--k-brand\s*[,)]/);
    expect(root.styles.base.color).toBe('var(--k-accent, rgb(0, 0, 0))');
    expect(root.styles.base.background).toBe('var(--k-brand-dark)');
  });

  it('replaces references, fallback included, with the colour of a removed token', () => {
    const { d, root } = withRefs();
    expect(inlineTokenRefs(d, 'brand', '#123456')).toBe(5);
    expect(root.styles.base.color).toBe('#123456');
    expect(root.props.text).toBe('<span style="color: #123456">hi</span>');
    expect(d.settings.customCss).toBe('.x { border-color: #123456 }');
    expect(root.styles.base.background).toBe('var(--k-brand-dark)');
  });
});
