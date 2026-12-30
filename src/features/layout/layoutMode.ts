/**
 * Free / Flow layout mode for pages and containers.
 *
 *  - Free: children are absolutely positioned (move them anywhere).
 *  - Flow: children are laid out by the container (flex/grid, or normal block flow).
 *
 * Switching converts the EXISTING children in place without visual jumps:
 *  Flow → Free measures every child at every breakpoint width on the live canvas and
 *  writes per-breakpoint left/top (so responsive layouts stay intact), and gives the
 *  container enough min-height to keep its size.
 *  Free → Flow builds a flex row (layers side by side) or column (reading order) with their
 *  typical spacing; offsets from the container's edge and other arrangements are not kept.
 */
import type { Draft } from 'immer';
import type { BreakpointId, KDocument, KNode, NodeId, StyleMap } from '@/core/model/types';
import { docApi } from '@/core/store/docStore';
import { uiApi } from '@/core/store/uiStore';
import { CHILD_FLOW_PROPS, setResponsive } from '@/core/store/actions';
import { atEachBreakpoint } from '@/features/canvas/breakpoints';
import { isFlexOrGrid, parsePx, resolveStyles } from '@/core/style/style';
import { elementFor, paddingOrigin, worldRectOf } from '@/features/canvas/measure';

export type LayoutMode = 'free' | 'flow';

const CONTAINER_LAYOUT_PROPS = [
  'flex-direction', 'flex-wrap', 'flex-flow', 'gap', 'row-gap', 'column-gap', 'justify-content', 'align-items', 'align-content',
  'place-items', 'place-content', 'grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-template', 'grid-auto-flow',
  'grid-auto-rows', 'grid-auto-columns', 'grid',
];
const POSITION_PROPS = ['position', 'left', 'top', 'right', 'bottom', 'inset'];

function isAbsolute(st: StyleMap) {
  return st.position === 'absolute' || st.position === 'fixed';
}

/** Current layout mode of a container at a breakpoint. */
export function layoutModeOf(doc: KDocument, id: NodeId, bp: BreakpointId = uiApi.state.breakpoint): LayoutMode {
  const n = doc.nodes[id];
  if (!n) return 'free';
  if (isFlexOrGrid(resolveStyles(doc, n, bp))) return 'flow';
  const hasStatic = n.children.some((c) => {
    const ch = doc.nodes[c];
    return ch && !ch.hidden && !isAbsolute(resolveStyles(doc, ch, bp));
  });
  return hasStatic ? 'flow' : 'free';
}

function del(n: Draft<KNode>, props: string[]) {
  for (const bp of Object.keys(n.styles)) {
    for (const p of props) delete n.styles[bp][p];
    if (bp !== 'base' && !Object.keys(n.styles[bp]).length) delete n.styles[bp];
  }
}

function set(n: Draft<KNode>, bp: BreakpointId, prop: string, value: string) {
  (n.styles[bp] ??= {})[prop] = value;
}

interface Measure {
  inner: { w: number; h: number };
  paddingBottom: number;
  children: Record<NodeId, { x: number; y: number; w: number; h: number }>;
}

/** Measure the container's static children relative to its padding box at every breakpoint. */
function measureAllBreakpoints(containerId: NodeId, childIds: NodeId[]): Record<BreakpointId, Measure> | null {
  return atEachBreakpoint(() => {
    const el = elementFor(containerId);
    const origin = el ? paddingOrigin(el) : null;
    if (!el || !origin) return null;
    const cs = getComputedStyle(el);
    const m: Measure = { inner: { w: el.clientWidth, h: el.clientHeight }, paddingBottom: parseFloat(cs.paddingBottom) || 0, children: {} };
    for (const id of childIds) {
      const cel = elementFor(id);
      const r = cel ? worldRectOf(cel) : null;
      if (r) m.children[id] = { x: r.x - origin.x, y: r.y - origin.y, w: r.w, h: r.h };
    }
    return m;
  });
}

/** Convert a container's flow children to free (absolute) positioning, in place. */
export function convertToFree(containerId: NodeId, opts: { skipHistory?: boolean; label?: string } = {}): boolean {
  const doc = docApi.doc;
  const c = doc.nodes[containerId];
  if (!c) return false;
  const base = doc.breakpoints[0]?.id ?? 'base';
  const flowKids = c.children.filter((id) => {
    const n = doc.nodes[id];
    return n && !n.hidden && !isAbsolute(resolveStyles(doc, n, base));
  });
  const wasFlexOrGrid = doc.breakpoints.some((bp) => isFlexOrGrid(resolveStyles(doc, c, bp.id)));
  if (!flowKids.length && !wasFlexOrGrid) return false;
  const measured = measureAllBreakpoints(containerId, flowKids);
  if (!measured) return false;
  const bps = doc.breakpoints.map((b) => b.id);

  docApi.mutate(
    opts.label ?? 'Switch layout to Free',
    (d) => {
      const cn = d.nodes[containerId];
      // Container: drop flex/grid layout, keep a positioning context and its size.
      del(cn, [...CONTAINER_LAYOUT_PROPS, 'display']);
      const pos = resolveStyles(d as KDocument, cn as KNode, base).position;
      if (!pos || pos === 'static') set(cn, 'base', 'position', 'relative');
      for (const bp of bps) {
        const m = measured[bp];
        if (!m) continue;
        const own = resolveStyles(d as KDocument, cn as KNode, bp);
        if (own.height && parsePx(own.height) != null) continue; // explicit height: keep
        let bottom = 0;
        for (const r of Object.values(m.children)) bottom = Math.max(bottom, r.y + r.h);
        const needed = Math.ceil(bottom + m.paddingBottom);
        const current = parsePx(own['min-height']) ?? 0;
        if (needed > current) set(cn, bp, 'min-height', `${needed}px`);
      }
      // Children: absolute at their measured spot at every breakpoint.
      for (const id of flowKids) {
        const n = d.nodes[id];
        del(n, [...CHILD_FLOW_PROPS, ...POSITION_PROPS]);
        for (const bp of Object.keys(n.styles)) if (bp !== base) delete n.styles[bp].width;
        set(n, 'base', 'position', 'absolute');
        let prevW: string | undefined;
        for (const bp of bps) {
          const r = measured[bp]?.children[id];
          if (!r) continue;
          set(n, bp, 'left', `${Math.round(r.x)}px`);
          set(n, bp, 'top', `${Math.round(r.y)}px`);
          const full = Math.abs(r.x) <= 1 && Math.abs(r.w - measured[bp].inner.w) <= 1;
          const w = full ? '100%' : `${Math.round(r.w)}px`;
          // an instance already at its master's width keeps following the master
          const master = n.type === 'instance' ? d.nodes[d.components[n.props.componentId ?? '']?.rootId ?? ''] : undefined;
          if (master && resolveStyles(d as KDocument, master as KNode, bp).width === w) continue;
          if (bp === base || w !== prevW) set(n, bp, 'width', w);
          prevW = w;
        }
      }
    },
    { skipHistory: opts.skipHistory },
  );
  return true;
}

interface Item {
  id: NodeId;
  x: number;
  y: number;
  w: number;
  h: number;
}

const median = (values: number[]) => (values.length ? Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]) : 0);

/**
 * The flex direction, order and spacing that best reproduce a set of free layers: one row when
 * they sit side by side and fit the width, otherwise a column in reading order.
 */
export function planFlow(items: Item[], width: number): { direction: 'row' | 'column'; order: NodeId[]; gap: number } {
  const across = [...items].sort((a, b) => a.x - b.x);
  const between = across.slice(1).map((b, i) => ({ a: across[i], b }));
  const sideBySide = items.length > 1 && between.every(({ a, b }) => b.x >= a.x + a.w - 2 && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y));
  if (sideBySide) {
    const gap = Math.max(0, median(between.map(({ a, b }) => b.x - a.x - a.w)));
    const needed = items.reduce((s, i) => s + i.w, 0) + gap * (items.length - 1);
    if (needed <= width + 1) return { direction: 'row', order: across.map((i) => i.id), gap };
  }
  const down = [...items].sort((a, b) => (Math.abs(a.y - b.y) > 8 ? a.y - b.y : a.x - b.x));
  const gaps = down.slice(1).map((b, i) => b.y - down[i].y - down[i].h).filter((g) => g > 0);
  return { direction: 'column', order: down.map((i) => i.id), gap: Math.min(64, median(gaps)) };
}

/** Convert a container's free (absolute) children to a flow row or column. */
export function convertToFlow(containerId: NodeId, opts: { label?: string } = {}): boolean {
  const doc = docApi.doc;
  const c = doc.nodes[containerId];
  if (!c) return false;
  const bps = doc.breakpoints.map((b) => b.id);
  const base = bps[0] ?? 'base';
  const abs = c.children.filter((id) => {
    const n = doc.nodes[id];
    return n && isAbsolute(resolveStyles(doc, n, base));
  });
  const shown = abs.filter((id) => !doc.nodes[id].hidden);
  const fromStyles = (bp: BreakpointId) => ({
    width: Infinity,
    items: shown.map((id) => {
      const st = resolveStyles(doc, doc.nodes[id], bp);
      return { id, x: parsePx(st.left) ?? 0, y: parsePx(st.top) ?? 0, w: parsePx(st.width) ?? 0, h: parsePx(st.height) ?? 0 };
    }),
  });
  const measured = atEachBreakpoint(() => {
    const el = elementFor(containerId);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      width: el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0),
      items: shown.flatMap((id) => {
        const cel = elementFor(id);
        const r = cel ? worldRectOf(cel) : null;
        return r ? [{ id, ...r }] : [];
      }),
    };
  });
  const plans = Object.fromEntries(
    bps.map((bp) => {
      const m = measured?.[bp] ?? fromStyles(bp);
      return [bp, planFlow(m.items, m.width)];
    }),
  );
  const hidden = abs.filter((id) => doc.nodes[id].hidden);

  docApi.mutate(opts.label ?? 'Switch layout to Flow', (d) => {
    const cn = d.nodes[containerId];
    // order: free children as planned at the base breakpoint, then hidden and remaining static ones
    const rest = cn.children.filter((id) => !abs.includes(id));
    cn.children = [...plans[base].order, ...hidden, ...rest];
    del(cn, CONTAINER_LAYOUT_PROPS);
    set(cn, 'base', 'display', 'flex');
    set(cn, 'base', 'align-items', 'flex-start');
    setResponsive(cn, 'flex-direction', Object.fromEntries(bps.map((bp) => [bp, plans[bp].direction])), bps);
    if (bps.some((bp) => plans[bp].gap)) setResponsive(cn, 'gap', Object.fromEntries(bps.map((bp) => [bp, `${plans[bp].gap}px`])), bps);
    for (const id of abs) del(d.nodes[id], POSITION_PROPS);
  });
  return true;
}

export function setLayoutMode(containerId: NodeId, mode: LayoutMode): boolean {
  if (layoutModeOf(docApi.doc, containerId) === mode) return false;
  return mode === 'free' ? convertToFree(containerId) : convertToFlow(containerId);
}
