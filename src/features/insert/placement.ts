/**
 * Placement of newly inserted subtrees: freeform parents get absolutely
 * positioned content centered in the visible part of the frame; flex/grid
 * parents simply receive the content in flow.
 */
import { flushSync } from 'react-dom';
import type { BreakpointId, KDocument, KNode, NodeId } from '@/core/model/types';
import { docApi, useDoc, type MutateOptions } from '@/core/store/docStore';
import { uiApi, useUI } from '@/core/store/uiStore';
import { currentRootId, insertionTarget } from '@/core/store/actions';
import { canContain, insertSubtree } from '@/core/model/tree';
import { layoutModeOf } from '@/features/layout/layoutMode';
import { elementFor, paddingOrigin, worldRectOf } from '@/features/canvas/measure';
import { isFlexOrGrid, parsePx, resolveStyles } from '@/core/style/style';

export interface Size {
  w: number;
  h: number;
}

export interface Subtree {
  rootId: NodeId;
  nodes: Record<NodeId, KNode>;
}

export function isFreeformParent(parentId: NodeId): boolean {
  const doc = docApi.doc;
  const p = doc.nodes[parentId];
  if (!p) return true;
  return !isFlexOrGrid(resolveStyles(doc, p, uiApi.state.breakpoint));
}

/** True when the parent has no positioning context (position static/unset at every breakpoint). */
export function isStaticParent(parentId: NodeId): boolean {
  const doc = docApi.doc;
  const p = doc.nodes[parentId];
  if (!p) return false;
  const pos = resolveStyles(doc, p, uiApi.state.breakpoint).position;
  return !pos || pos === 'static';
}

function cssEscape(s: string) {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&');
}

/** Rect of a node in frame coordinates (unscaled px), measured from the canvas DOM. */
function nodeRectInFrame(id: NodeId): { x: number; y: number; w: number; h: number } | null {
  const frame = document.querySelector<HTMLElement>('.kc-root [data-kroot]') ?? document.querySelector<HTMLElement>('.kc-root');
  const el = document.querySelector<HTMLElement>(`.kc-root [data-kid="${cssEscape(id)}"]`);
  if (!frame || !el) return null;
  const z = uiApi.state.viewport.zoom || 1;
  const fr = frame.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return { x: (r.left - fr.left) / z + el.clientLeft, y: (r.top - fr.top) / z + el.clientTop, w: el.clientWidth, h: el.clientHeight };
}

/** Center of the visible part of the current frame, in frame coordinates. */
export function visibleFrameCenter(): { x: number; y: number } {
  const ui = uiApi.state;
  const { zoom, panX, panY } = ui.viewport;
  const vp = document.querySelector<HTMLElement>('.kc-viewport');
  const frameEl = document.querySelector<HTMLElement>('.kc-root');
  const vpW = vp?.clientWidth ?? 1000;
  const vpH = vp?.clientHeight ?? 700;
  const fw = ui.canvasWidth;
  const fh = frameEl?.offsetHeight || 900;
  const x0 = Math.max(0, -panX / zoom);
  const y0 = Math.max(0, -panY / zoom);
  const x1 = Math.min(fw, (vpW - panX) / zoom);
  const y1 = Math.min(fh, (vpH - panY) / zoom);
  if (x1 > x0 && y1 > y0) return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
  return { x: fw / 2, y: Math.min(fh, 700) / 2 };
}

/**
 * Top-left position (parent coordinates) for content of `size` centered in the
 * visible part of the frame, clamped into the parent.
 */
export function centeredPosition(parentId: NodeId, size: Size, fullWidth = false): { left: number; top: number } {
  const c = visibleFrameCenter();
  const doc = docApi.doc;
  const isRoot = !doc.nodes[parentId]?.parent;
  const pr = isRoot ? null : nodeRectInFrame(parentId);
  const ox = pr?.x ?? 0;
  const oy = pr?.y ?? 0;
  const pw = pr?.w ?? uiApi.state.canvasWidth;
  const ph = pr?.h ?? Infinity;
  let left = fullWidth ? 0 : c.x - ox - size.w / 2;
  let top = c.y - oy - size.h / 2;
  left = Math.min(Math.max(0, left), Math.max(0, pw - size.w));
  top = Math.max(0, isRoot ? top : Math.min(top, Math.max(0, ph - size.h)));
  return { left: Math.round(left), top: Math.round(top) };
}

const CASCADE_STEP = 24;
const CASCADE_MAX = 10;

/**
 * Click-inserting several items would stack them all at the same centered spot. Shift the
 * position diagonally (24px per step) while a sibling already sits there, wrapping back to the
 * start after a few steps so items never drift off screen.
 */
export function cascadeFrom(parentId: NodeId, pos: { left: number; top: number }, opts: { horizontal?: boolean } = {}): { left: number; top: number } {
  const doc = docApi.doc;
  const parent = doc.nodes[parentId];
  if (!parent) return pos;
  const bp = uiApi.state.breakpoint;
  const taken = new Set<string>();
  for (const c of parent.children) {
    const n = doc.nodes[c];
    if (!n) continue;
    const st = resolveStyles(doc, n, bp);
    if (st.position !== 'absolute') continue;
    taken.add(`${parsePx(st.left) ?? 0}:${parsePx(st.top) ?? 0}`);
  }
  const at = (k: number) => ({ left: pos.left + (opts.horizontal === false ? 0 : k * CASCADE_STEP), top: pos.top + k * CASCADE_STEP });
  let k = 0;
  while (k < CASCADE_MAX && taken.has(`${at(k).left}:${at(k).top}`)) k++;
  return k >= CASCADE_MAX ? pos : at(k);
}

/** Make a subtree root absolutely positioned at (left, top). */
export function positionAbsolute(sub: Subtree, left: number, top: number) {
  const root = sub.nodes[sub.rootId];
  const base = root.styles.base;
  base.position = 'absolute';
  base.left = `${Math.round(left)}px`;
  base.top = `${Math.round(top)}px`;
  for (const bp of Object.keys(root.styles)) {
    if (bp === 'base') continue;
    delete root.styles[bp].position;
    delete root.styles[bp].left;
    delete root.styles[bp].top;
  }
}

// ─── Where new content goes ──────────────────────────────────────────────────

/**
 * A spot remembered by id, so it can be captured when an AI run starts and still
 * be used after the selection moved on or a layer was deleted.
 */
export interface Placement {
  rootId: NodeId;
  /** container to insert into (the page itself for sections) */
  parentId: NodeId;
  /** sibling to go after; the end of the parent when unset or deleted */
  afterId?: NodeId;
}

/** Full-width sections stay at page level: after the selected top-level block, else at the end. */
export function sectionPlacement(selection: NodeId[] = uiApi.state.selection): Placement | null {
  const rootId = currentRootId();
  const doc = docApi.doc;
  if (!rootId) return null;
  const blocks = selection.map((id) => {
    let n = doc.nodes[id];
    while (n?.parent && n.parent !== rootId) n = doc.nodes[n.parent];
    return n?.parent === rootId ? doc.nodes[rootId].children.indexOf(n.id) : -1;
  });
  return { rootId, parentId: rootId, afterId: doc.nodes[rootId].children[Math.max(-1, ...blocks)] };
}

/** Smaller content: into the selected container (or beside the selected layer), but never inside `avoid`. */
export function contentPlacement(avoid: NodeId[] = [], selection: NodeId[] = uiApi.state.selection): Placement | null {
  const rootId = currentRootId();
  const doc = docApi.doc;
  if (!rootId) return null;
  let parentId = rootId;
  let afterId: NodeId | undefined;
  const n = selection.length === 1 ? doc.nodes[selection[0]] : undefined;
  if (n && canContain(doc.nodes, n.id) && n.type !== 'button' && n.type !== 'link') parentId = n.id;
  else if (n?.parent) {
    parentId = n.parent;
    afterId = n.id;
  }
  for (let at: NodeId | null | undefined = parentId; at && at !== rootId; at = doc.nodes[at]?.parent) {
    const up = doc.nodes[at]?.parent;
    if (up && avoid.includes(at)) {
      parentId = up;
      afterId = at;
    }
  }
  return { rootId, parentId, afterId };
}

/** Turn a remembered spot into a parent and index that exist now. */
export function resolvePlacement(place: Placement | null | undefined): { parentId: NodeId; index?: number } | null {
  const rootId = currentRootId();
  if (!rootId) return null;
  const doc = docApi.doc;
  const parent = place && place.rootId === rootId ? doc.nodes[place.parentId] : undefined;
  if (!parent) return { parentId: rootId };
  const after = place!.afterId ? parent.children.indexOf(place!.afterId) : -1;
  return { parentId: parent.id, index: after >= 0 ? after + 1 : undefined };
}

interface Box {
  y: number;
  h: number;
}

/**
 * Boxes of the page's blocks (relative to its padding box) at every breakpoint,
 * from the live canvas; from the styles when there is no canvas to look at.
 */
function measureBlocks(rootId: NodeId, ids: NodeId[]): Record<BreakpointId, Record<NodeId, Box>> {
  const doc = docApi.doc;
  const ui = uiApi.state;
  const saved = { breakpoint: ui.breakpoint, canvasWidth: ui.canvasWidth };
  const live = typeof document !== 'undefined' && !!document.querySelector('.kc-root');
  const out: Record<BreakpointId, Record<NodeId, Box>> = {};
  try {
    for (const bp of doc.breakpoints) {
      if (live) flushSync(() => useUI.setState({ breakpoint: bp.id, canvasWidth: bp.width }));
      const rootEl = live ? elementFor(rootId) : null;
      const origin = rootEl ? paddingOrigin(rootEl) : null;
      const boxes: Record<NodeId, Box> = (out[bp.id] = {});
      for (const id of ids) {
        const st = resolveStyles(doc, doc.nodes[id], bp.id);
        if (st.display === 'none') continue;
        const el = origin ? elementFor(id) : null;
        const r = el ? worldRectOf(el) : null;
        if (r) boxes[id] = { y: r.y - origin!.y, h: r.h };
        else if (!origin) boxes[id] = { y: parsePx(st.top) ?? 0, h: parsePx(st.height) ?? parsePx(st['min-height']) ?? 0 };
      }
    }
  } finally {
    if (live) flushSync(() => useUI.setState(saved));
  }
  return out;
}

/**
 * Insert a full-width section into the page (one undo step, or part of the open one).
 * On a Free page it goes right below the block it follows and the blocks under
 * that move down by its height, at every breakpoint. When that block shares its
 * row with something taller, the section goes to the end instead.
 */
export function insertSection(sub: Subtree, place: Placement | null, label: string, opts: MutateOptions = {}): void {
  const to = resolvePlacement(place ? { ...place, parentId: place.rootId } : null);
  if (!to) return;
  const rootId = to.parentId;
  const doc = docApi.doc;
  const root = doc.nodes[rootId];
  const base = doc.breakpoints[0]?.id ?? 'base';
  const node = sub.nodes[sub.rootId];
  const styles = node.styles.base;
  if (!styles.width && !styles['max-width']) styles.width = '100%';

  if (layoutModeOf(doc, rootId, base) === 'flow') {
    docApi.mutate(label, (d) => void insertSubtree(d as KDocument, sub, rootId, to.index), opts);
    return;
  }

  // blocks placed by hand; fixed bars and things pinned to the bottom stay where they are
  const blocks = root.children.filter((id) => {
    const n = doc.nodes[id];
    if (!n || n.hidden) return false;
    const st = resolveStyles(doc, n, base);
    return st.position === 'absolute' && !(st.bottom && !st.top);
  });
  positionAbsolute(sub, 0, 0);
  if (styles.width !== '100%' || styles['max-width']) Object.assign(styles, { right: '0px', 'margin-left': 'auto', 'margin-right': 'auto' });
  const rootPos = resolveStyles(doc, root, base).position;

  const own = !useDoc.getState().tx;
  if (own) docApi.begin(label, { ai: opts.ai });
  try {
    docApi.mutate(
      label,
      (d) => {
        if (!rootPos || rootPos === 'static') d.nodes[rootId].styles.base.position = 'relative';
        insertSubtree(d as KDocument, sub, rootId, to.index);
      },
      opts,
    );
    const measured = measureBlocks(rootId, [...blocks, sub.rootId]);
    const anchor = place?.afterId && blocks.includes(place.afterId) ? place.afterId : undefined;
    const bottom = (b: Box) => b.y + b.h;
    // a block crossing the line below the anchor would end up under the new section
    const midPage =
      !!anchor &&
      Object.values(measured).every((boxes) => {
        const a = boxes[anchor];
        return !!a && blocks.every((id) => id === anchor || !boxes[id] || bottom(boxes[id]) <= bottom(a) + 4 || boxes[id].y >= bottom(a) - 4);
      });

    docApi.mutate(
      label,
      (d) => {
        const page = d.nodes[rootId];
        const now = docApi.doc;
        const tops: Record<NodeId, Record<BreakpointId, string>> = {};
        const moved = new Set<NodeId>();
        const heights: { bp: BreakpointId; needed: number; current: number }[] = [];
        for (const bp of now.breakpoints) {
          const boxes = measured[bp.id];
          const rest = blocks.filter((id) => boxes[id]);
          const added = boxes[sub.rootId];
          const height = added ? bottom(added) : 0;
          const cut = midPage ? bottom(boxes[anchor!]) : Math.max(0, ...rest.map((id) => bottom(boxes[id])));
          (tops[sub.rootId] ??= {})[bp.id] = `${Math.round(cut)}px`;
          let end = cut + height;
          for (const id of rest) {
            const top = parsePx(resolveStyles(now, now.nodes[id], bp.id).top) ?? boxes[id].y;
            const below = midPage && id !== anchor && boxes[id].y >= cut - 4;
            if (below) moved.add(id);
            (tops[id] ??= {})[bp.id] = `${Math.round(below ? top + height : top)}px`;
            end = Math.max(end, bottom(boxes[id]) + (below ? height : 0));
          }
          const st = resolveStyles(now, now.nodes[rootId], bp.id);
          if (parsePx(st.height) == null) heights.push({ bp: bp.id, needed: Math.ceil(end), current: parsePx(st['min-height']) ?? 0 });
        }
        for (const id of [sub.rootId, ...moved]) {
          for (const [bp, top] of Object.entries(tops[id])) (d.nodes[id].styles[bp] ??= {}).top = top;
        }
        // absolute blocks don't stretch the page: give it room for them
        if (heights.some((h) => h.needed > h.current)) {
          for (const h of heights) (page.styles[h.bp] ??= {})['min-height'] = `${Math.max(h.needed, h.current)}px`;
        }
        if (!midPage) page.children.push(...page.children.splice(page.children.indexOf(sub.rootId), 1));
      },
      opts,
    );
  } finally {
    if (own) docApi.commit(label);
  }
}

/**
 * Insert one or more built subtrees at the insertion target as ONE history step
 * and select them. In freeform parents roots are absolutely positioned: centered
 * at `point` (parent coords) when given, otherwise centered in the visible frame.
 */
export function insertSubtrees(
  subs: { sub: Subtree; size?: Size }[],
  opts: { label: string; parentId?: NodeId; index?: number; point?: { x: number; y: number }; stagger?: number } = { label: 'Insert' },
): NodeId[] {
  if (!subs.length) return [];
  const target = opts.parentId ? { parentId: opts.parentId, index: opts.index } : insertionTarget();
  if (!target) return [];
  const freeform = isFreeformParent(target.parentId);
  const stagger = opts.stagger ?? 24;
  if (freeform) {
    subs.forEach(({ sub, size }, i) => {
      const s = size ?? { w: 240, h: 160 };
      const fullWidth = sub.nodes[sub.rootId].styles.base.width === '100%' && !sub.nodes[sub.rootId].styles.base['max-width'];
      let pos: { left: number; top: number };
      if (opts.point) pos = { left: fullWidth ? 0 : opts.point.x - s.w / 2, top: opts.point.y - s.h / 2 };
      else pos = cascadeFrom(target.parentId, centeredPosition(target.parentId, s, fullWidth), { horizontal: !fullWidth });
      positionAbsolute(sub, pos.left + i * stagger, pos.top + i * stagger);
    });
  }
  // Absolutely positioned content needs a positioned parent (e.g. free placement into a flex section).
  const parentStatic = freeform && isStaticParent(target.parentId);
  docApi.mutate(opts.label, (d) => {
    if (parentStatic) d.nodes[target.parentId].styles.base.position = 'relative';
    let at = target.index;
    for (const { sub } of subs) {
      insertSubtree(d as KDocument, sub, target.parentId, at);
      if (at != null) at++;
    }
  });
  const ids = subs.map((s) => s.sub.rootId);
  uiApi.state.select(ids);
  revealNode(ids[0]);
  return ids;
}

/**
 * Pan the canvas so a freshly inserted node is visible (no-op when already in view).
 * With `fromTop` (sections) its beginning has to be in the upper part of the view.
 */
export function revealNode(id: NodeId, fromTop = false) {
  requestAnimationFrame(() => {
    const vp = document.querySelector<HTMLElement>('.kc-viewport');
    const el = document.querySelector<HTMLElement>(`.kc-root [data-kid="${cssEscape(id)}"]`);
    if (!vp || !el) return;
    const v = vp.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const visible = fromTop
      ? r.top >= v.top && r.top <= v.top + v.height * 0.5
      : r.bottom > v.top + 40 && r.top < v.bottom - 40 && r.right > v.left + 40 && r.left < v.right - 40;
    if (visible) return;
    const { panX, panY } = uiApi.state.viewport;
    const dy = fromTop ? r.top - (v.top + Math.min(80, v.height * 0.1)) : r.top + Math.min(r.height, v.height * 0.6) / 2 - (v.top + v.height / 2);
    const dx = r.width > v.width ? 0 : r.left + r.width / 2 - (v.left + v.width / 2);
    uiApi.state.setViewport({ panX: panX - dx, panY: panY - dy });
  });
}
