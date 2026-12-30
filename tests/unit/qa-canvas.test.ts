/** Canvas and structure editing: grouping, pasting, components, text overrides, layout mode. */
import { beforeEach, describe, expect, it } from 'vitest';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { createDocument, createNode } from '@/core/model/factory';
import { insertNode, repairDocument } from '@/core/model/tree';
import { deleteNodes, duplicateNodes, groupNodes, selectAll } from '@/core/store/actions';
import { resolveStyles } from '@/core/style/style';
import type { KDocument, KNode, NodeId } from '@/core/model/types';
import { createComponentFromNode } from '@/features/components/componentActions';
import { placeAbsolute } from '@/features/canvas/styleWrite';
import { planFlow } from '@/features/layout/layoutMode';

let root = '';
beforeEach(() => {
  const doc = createDocument('Test');
  useDoc.getState().loadDocument(doc);
  useUI.getState().set({ activePageId: doc.pages[0].id, selection: [], breakpoint: 'base', editingComponentId: null });
  root = doc.pages[0].rootId;
});

const doc = () => useDoc.getState().doc;
function add(styles: Record<string, string>, opts: Partial<KNode> = {}, parent: NodeId = root) {
  const n = createNode('box', { replaceStyles: true, styles });
  Object.assign(n, opts);
  useDoc.getState().mutate('add', (d) => insertNode(d as KDocument, n, parent));
  return n.id;
}
const at = (id: NodeId, bp: string) => resolveStyles(doc(), doc().nodes[id], bp);

describe('grouping', () => {
  it('keeps each breakpoint’s own layout', () => {
    const a = add({ position: 'absolute', left: '0px', top: '0px', width: '100%' });
    const b = add({ position: 'absolute', left: '0px', top: '500px', width: '100%' });
    const rects = (w: number, second: number) => ({ [a]: { x: 0, y: 0, w, h: 100 }, [b]: { x: 0, y: second, w, h: 100 } });
    const gid = groupNodes([a, b], rects(1440, 500), 'Group', { base: rects(1440, 500), tablet: rects(768, 700), mobile: rects(390, 900) })!;
    expect(at(gid, 'base')).toMatchObject({ width: '1440px', height: '600px' });
    expect(at(gid, 'mobile')).toMatchObject({ width: '390px', height: '1000px' });
    expect(at(b, 'base').top).toBe('500px');
    expect(at(b, 'tablet').top).toBe('700px');
    expect(at(b, 'mobile').top).toBe('900px');
    expect(at(a, 'mobile').width).toBe('100%');
  });
});

describe('positions on narrow breakpoints', () => {
  it('offsets a duplicate on every breakpoint', () => {
    const a = add({ position: 'absolute', left: '0px', top: '0px' });
    useDoc.getState().mutate('mobile', (d) => void (d.nodes[a].styles.mobile = { top: '40px' }));
    const [copy] = duplicateNodes([a]);
    expect(at(copy, 'base').top).toBe('16px');
    expect(at(copy, 'mobile').top).toBe('56px');
  });
  it('gives a layer placed on mobile a desktop position when it has none', () => {
    const n = createNode('box');
    useDoc.getState().mutate('add', (d) => {
      placeAbsolute(n as never, 'mobile', 48, 104);
      insertNode(d as KDocument, n, root);
    });
    expect(at(n.id, 'base')).toMatchObject({ left: '48px', top: '104px' });
  });
});

describe('component sizes', () => {
  it('leaves the size on the master so instances follow it', () => {
    const card = add({ position: 'absolute', left: '40px', top: '60px', width: '320px', height: '200px' });
    createComponentFromNode(card);
    const inst = doc().nodes[doc().nodes[root].children[0]];
    expect(inst.styles.base.width).toBeUndefined();
    expect(inst.styles.base.height).toBeUndefined();
  });
  it('drops copied sizes from saved projects and keeps real ones', () => {
    const card = add({ position: 'absolute', width: '320px', height: '200px' });
    createComponentFromNode(card);
    const saved = structuredClone(doc());
    const inst = saved.nodes[saved.nodes[root].children[0]];
    inst.styles.base.width = '320px'; // copy made by an older version
    inst.styles.base.height = '90px'; // set by the user
    repairDocument(saved);
    expect(inst.styles.base.width).toBeUndefined();
    expect(inst.styles.base.height).toBe('90px');
  });
});

describe('locked and hidden layers', () => {
  it('does not select hidden or locked layers with Select all', () => {
    const a = add({});
    add({}, { hidden: true });
    add({}, { locked: true });
    selectAll();
    expect(useUI.getState().selection).toEqual([a]);
  });
  it('leaves locked layers alone on delete', () => {
    const a = add({}, { locked: true });
    deleteNodes([a]);
    expect(doc().nodes[a]).toBeTruthy();
  });
});

describe('planning a flow layout', () => {
  const item = (id: string, x: number, y: number) => ({ id, x, y, w: 100, h: 80 });
  it('builds a row from side-by-side layers, left to right', () => {
    expect(planFlow([item('b', 140, 6), item('a', 0, 0), item('c', 280, 0)], 800)).toEqual({ direction: 'row', order: ['a', 'b', 'c'], gap: 40 });
  });
  it('builds a column when stacked or when the row does not fit', () => {
    expect(planFlow([item('b', 0, 100), item('a', 0, 0)], 800)).toMatchObject({ direction: 'column', order: ['a', 'b'], gap: 20 });
    expect(planFlow([item('a', 0, 0), item('b', 140, 0)], 200).direction).toBe('column');
  });
});
