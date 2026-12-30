/** Regressions from the AI / app-shell QA pass: placement, errors from Ollama, cut-off replies, field keys. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { createDocument, createNode } from '@/core/model/factory';
import { importHtml } from '@/core/io/htmlImport';
import { editTargets, insertGenerated, placementFor } from '@/core/ai/apply';
import { runAIJob, type AIJob } from '@/core/ai/generate';
import { addressProblem, chat, normalizeBaseUrl } from '@/core/ai/ollama';
import { contentPlacement, insertSection, resolvePlacement, sectionPlacement } from '@/features/insert/placement';
import { fieldKeys } from '@/features/command/fieldKeys';
import { platform } from '@/platform';

function reset() {
  const doc = createDocument('t');
  useDoc.getState().loadDocument(doc);
  useUI.getState().set({ activePageId: doc.pages[0].id, selection: [], breakpoint: 'base', editingComponentId: null });
  return doc.pages[0].rootId;
}

const nodes = () => useDoc.getState().doc.nodes;
const kids = (id: string) => nodes()[id].children;
const top = (id: string, bp = 'base') => nodes()[id].styles[bp]?.top;

/** An absolutely placed block; without a canvas the styles are what gets measured. */
function block(root: string, y: number, h: number, extra: Record<string, Record<string, string>> = {}) {
  const n = createNode('box', { replaceStyles: true, styles: { position: 'absolute', left: '0px', top: `${y}px`, width: '100%', height: `${h}px` } });
  for (const [bp, s] of Object.entries(extra)) n.styles[bp] = s;
  useDoc.getState().mutate('seed', (d) => {
    d.nodes[n.id] = { ...n, parent: root };
    d.nodes[root].children.push(n.id);
  });
  return n.id;
}

function section(height = 100) {
  const n = createNode('box', { replaceStyles: true, styles: { height: `${height}px` } });
  return { rootId: n.id, nodes: { [n.id]: n } };
}

const html = (markup: string) => importHtml(markup, { breakpoints: useDoc.getState().doc.breakpoints, aiGenerated: true });

afterEach(() => vi.restoreAllMocks());

describe('where new sections go', () => {
  it('starts an empty page at the top and appends after the last block', () => {
    const root = reset();
    const a = section(300);
    insertSection(a, sectionPlacement(), 'a');
    expect(top(a.rootId)).toBe('0px');
    const b = section(200);
    insertSection(b, sectionPlacement(), 'b');
    expect(kids(root)).toEqual([a.rootId, b.rootId]);
    expect(top(b.rootId)).toBe('300px');
    expect(useDoc.getState().past).toHaveLength(2);
  });

  it('goes after the selected block and pushes the rest down at every breakpoint', () => {
    const root = reset();
    const a = block(root, 0, 300, { mobile: { height: '500px' } });
    const b = block(root, 300, 200, { mobile: { top: '500px' } });
    useUI.getState().select([a]);
    const c = section(100);
    insertSection(c, sectionPlacement(), 'c');
    expect(kids(root)).toEqual([a, c.rootId, b]);
    expect([top(c.rootId), top(b)]).toEqual(['300px', '400px']);
    expect([top(c.rootId, 'mobile'), top(b, 'mobile')]).toEqual(['500px', '600px']);
    useDoc.getState().undo();
    expect(top(b)).toBe('300px');
    expect(kids(root)).toEqual([a, b]);
  });

  it('goes to the end when the selected block shares its row with a taller one', () => {
    const root = reset();
    const a = block(root, 0, 100);
    const tall = block(root, 0, 400);
    useUI.getState().select([a]);
    const c = section(100);
    insertSection(c, sectionPlacement(), 'c');
    expect(top(c.rootId)).toBe('400px');
    expect(top(tall)).toBe('0px');
    expect(kids(root).at(-1)).toBe(c.rootId);
  });

  it('never goes inside the selected container, and survives the block being deleted', () => {
    const root = reset();
    const a = block(root, 0, 300);
    useUI.getState().select([a]);
    const place = sectionPlacement()!;
    expect(place.parentId).toBe(root);
    useDoc.getState().mutate('delete', (d) => {
      delete d.nodes[a];
      d.nodes[root].children = [];
    });
    const c = section();
    insertSection(c, place, 'c');
    expect(kids(root)).toEqual([c.rootId]);
  });

  it('keeps components out of the previous AI result', async () => {
    const root = reset();
    const first = await insertGenerated(html('<div style="padding:20px"><div style="padding:8px">card</div></div>'), 'component', 'one');
    const [result] = first.rootIds;
    expect(useUI.getState().selection).toEqual([result]);
    expect(placementFor('component')).toMatchObject({ parentId: root, afterId: result });
    // also with something inside it selected
    useUI.getState().select([kids(result)[0]]);
    expect(placementFor('component')).toMatchObject({ parentId: root, afterId: result });
  });

  it('falls back to the page when the captured container is gone', () => {
    const root = reset();
    const a = block(root, 0, 300);
    const place = contentPlacement([], [a])!;
    expect(place.parentId).toBe(a);
    useDoc.getState().mutate('delete', (d) => {
      delete d.nodes[a];
      d.nodes[root].children = [];
    });
    expect(resolvePlacement(place)).toEqual({ parentId: root });
  });

  it('regenerate replaces the latest result in one undo step, else adds beside it', async () => {
    const root = reset();
    const one = await insertGenerated(html('<section style="height:200px">one</section>'), 'section', 'one');
    const two = await insertGenerated(html('<section style="height:100px">two</section>'), 'section', 'two', { replace: { historyId: one.historyId, rootIds: one.rootIds } });
    expect(kids(root)).toEqual(two.rootIds);
    expect(top(two.rootIds[0])).toBe('0px');
    useDoc.getState().undo();
    expect(kids(root)).toEqual(one.rootIds);
    useDoc.getState().redo();
    // something else happened since: keep the old one
    useDoc.getState().mutate('other', (d) => void (d.nodes[root].name = 'Renamed'));
    const three = await insertGenerated(html('<section style="height:50px">three</section>'), 'section', 'three', { replace: { historyId: two.historyId, rootIds: two.rootIds } });
    expect(kids(root)).toEqual([...two.rootIds, ...three.rootIds]);
  });
});

/** Answer the chat request the way the desktop app does: body through chunks, `text` empty. */
function reply(chunks: string[], res: { ok?: boolean; status?: number } = {}, fail?: string) {
  return vi.spyOn(platform.http, 'request').mockImplementation(async (_req, onChunk) => {
    for (const c of chunks) onChunk?.(c);
    if (fail) throw new Error(fail);
    return { ok: res.ok ?? true, status: res.status ?? 200, text: '' };
  });
}
const line = (o: object) => JSON.stringify(o) + '\n';
const ask = () => chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, undefined, undefined, { baseUrl: 'http://127.0.0.1:1' });

describe('what Ollama says when it fails', () => {
  it('keeps the message of an error status, with or without a newline', async () => {
    for (const body of [line({ error: 'model requires more system memory' }), '{"error":"model requires more system memory"}']) {
      reply([body], { ok: false, status: 500 });
      await expect(ask()).rejects.toThrow('Ollama error 500: model requires more system memory');
    }
  });
  it('does not call an error inside a reply "404"', async () => {
    reply([line({ message: { content: 'a' } }), line({ error: 'llama runner process has terminated' })]);
    await expect(ask()).rejects.toThrow(/stopped with an error: llama runner/);
  });
  it('rejects a reply that ends before it is done', async () => {
    reply([line({ message: { content: '<section>' } })]);
    await expect(ask()).rejects.toThrow(/stopped before it was finished/);
  });
  it('says the connection was lost, not that Ollama is not running', async () => {
    reply([line({ message: { content: 'a' } })], {}, 'terminated');
    await expect(ask()).rejects.toThrow(/connection to Ollama was lost/);
  });
  it('explains addresses it cannot use', async () => {
    expect(normalizeBaseUrl('ftp://x')).toBe('ftp://x');
    expect(addressProblem('ftp://x')).toMatch(/not a web address/);
    expect(addressProblem(normalizeBaseUrl('not a url'))).toMatch(/“not a url” is not a server address/);
    expect(addressProblem('http://127.0.0.1:11434')).toBeNull();
    reply([], {}, 'Error invoking remote method: Error: Host "example.com" is not on this machine or your local network.');
    await expect(ask()).rejects.toThrow(/^Host "example.com" is not on this machine/);
  });
});

describe('replies that cannot be used', () => {
  const job = (p: Partial<AIJob>): AIJob => ({
    mode: 'section', prompt: 'x', model: 'm', modelLoaded: true, styleSource: 'fresh', settings: { temperature: 0, numCtx: 8192, keepAlive: '', think: false }, selection: [], ...p,
  });
  const chatReply = (content: string, reason = 'stop') => line({ message: { content } }) + line({ done: true, done_reason: reason });

  it('gives a cut-off reply more room and says that is what happened', async () => {
    reset();
    const budgets: number[] = [];
    vi.spyOn(platform.http, 'request').mockImplementation(async (req, onChunk) => {
      budgets.push(JSON.parse(req.body!).options.num_predict);
      onChunk?.(chatReply('<sect', 'length'));
      return { ok: true, status: 200, text: '' };
    });
    await expect(runAIJob(job({}), {}, new AbortController().signal)).rejects.toThrow(/ran out of room/);
    expect(budgets[1]).toBeGreaterThan(budgets[0]);
  });

  it('keeps changes made to the selection while the model was writing', async () => {
    reset();
    const card = await insertGenerated(html('<div><h2>Title</h2><p>Body</p></div>'), 'component', 'card');
    const title = kids(card.rootIds[0])[0];
    vi.spyOn(platform.http, 'request').mockImplementation(async (_req, onChunk) => {
      useDoc.getState().mutate('typing', (d) => void (d.nodes[title].props.text = 'Mine'));
      onChunk?.(chatReply(`<div data-kid="${card.rootIds[0]}"><h2 data-kid="${title}">Theirs</h2></div>`));
      return { ok: true, status: 200, text: '' };
    });
    await expect(runAIJob(job({ mode: 'edit', selection: card.rootIds }), {}, new AbortController().signal)).rejects.toThrow(/your version was kept/);
    expect(nodes()[title].props.text).toBe('Mine');
  });

  it('does not replace a selection with "Done!"', async () => {
    const root = reset();
    const card = await insertGenerated(html('<div><h2>Title</h2><p>Body</p><button>Go</button></div>'), 'component', 'card');
    reply([chatReply('<p>Done!</p>')]);
    await expect(runAIJob(job({ mode: 'edit', selection: card.rootIds }), {}, new AbortController().signal)).rejects.toThrow(/Nothing was changed/);
    expect(kids(root)).toEqual(card.rootIds);
    expect(editTargets(useDoc.getState().doc, card.rootIds).ids).toEqual(card.rootIds);
  });
});

describe('keys in the AI prompt and library search', () => {
  const press = (key: string, ctrlKey = false) => {
    const stop = vi.fn();
    const blur = vi.fn();
    fieldKeys({ key, ctrlKey, metaKey: false, stopPropagation: stop, preventDefault: () => {}, currentTarget: { blur } } as never);
    return { stopped: stop.mock.calls.length > 0, blur };
  };
  it('lets app shortcuts through but keeps typing and text editing', () => {
    expect(press('k', true).stopped).toBe(false);
    expect(press('s', true).stopped).toBe(false);
    for (const k of ['a', 'c', 'v', 'x', 'z']) expect(press(k, true).stopped).toBe(true);
    expect(press('a').stopped).toBe(true);
  });
});
