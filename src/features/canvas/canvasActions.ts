/**
 * Canvas-level actions that need geometry (grouping with measured rects,
 * nudging, visibility/lock toggles, flow reordering with the keyboard).
 */
import type { NodeId } from '@/core/model/types';
import { docApi } from '@/core/store/docStore';
import { uiApi } from '@/core/store/uiStore';
import { currentRootId, groupNodes, setNodeFields, ungroupNodes, type FreedGeometry, type Rect } from '@/core/store/actions';
import { pruneDescendants, sortByTreeOrder } from '@/core/model/tree';
import { parsePx, resolveStyles } from '@/core/style/style';
import { toast } from 'sonner';
import { elementFor, isAbsoluteEl, nodeRotation, paddingOrigin, worldRectOf } from './measure';
import { atEachBreakpoint } from './breakpoints';
import { rectCenter, rotateVec } from './geometry';
import { flowLayoutOf } from './hitTest';
import { writeStyle } from './styleWrite';

function rootSet(): Set<NodeId> {
  const doc = docApi.doc;
  return new Set([...doc.pages.map((p) => p.rootId), ...Object.values(doc.components).map((c) => c.rootId)]);
}

function selectionTargets(): NodeId[] {
  const doc = docApi.doc;
  const roots = rootSet();
  return sortByTreeOrder(doc.nodes, pruneDescendants(doc.nodes, uiApi.state.selection)).filter((id) => doc.nodes[id] && !roots.has(id));
}

/** Rect of a child relative to its parent's padding box (CSS left/top space). */
function rectInParent(id: NodeId): Rect | null {
  const doc = docApi.doc;
  const n = doc.nodes[id];
  const el = elementFor(id);
  const pel = elementFor(n?.parent);
  if (!n || !el || !pel) return null;
  const r = worldRectOf(el);
  const o = paddingOrigin(pel);
  if (!r || !o) return null;
  const cs = getComputedStyle(el);
  const st = resolveStyles(doc, n, uiApi.state.breakpoint);
  const left = parsePx(st.left);
  const top = parsePx(st.top);
  return {
    x: left ?? r.x - o.x - (parseFloat(cs.marginLeft) || 0),
    y: top ?? r.y - o.y - (parseFloat(cs.marginTop) || 0),
    w: r.w,
    h: r.h,
  };
}

/** Group with measured geometry so absolutely positioned children don't jump. */
export function groupSelection(): NodeId | null {
  const ids = selectionTargets();
  if (!ids.length) return null;
  const doc = docApi.doc;
  const parent = doc.nodes[ids[0]].parent;
  if (ids.some((id) => doc.nodes[id].parent !== parent)) {
    toast.error('Group needs layers that share a parent');
    return null;
  }
  const read = () => {
    const rects: Record<NodeId, Rect> = {};
    for (const id of ids) {
      // hidden layers have no box: place them from their own left/top
      const st = resolveStyles(docApi.doc, docApi.doc.nodes[id], uiApi.state.breakpoint);
      rects[id] = rectInParent(id) ?? { x: parsePx(st.left) ?? 0, y: parsePx(st.top) ?? 0, w: 0, h: 0 };
    }
    return rects;
  };
  const responsive = atEachBreakpoint(read) ?? undefined;
  return groupNodes(ids, responsive?.base ?? read(), 'Group', responsive);
}

const TEXT_TYPES = new Set(['text', 'button', 'link']);
const isPlaced = (position: string | undefined) => position === 'absolute' || position === 'fixed';

/**
 * Where each child of a freely placed group has to go so that nothing moves when the group is
 * removed: its place inside the (possibly rotated) group, at every breakpoint.
 */
function freedGeometry(groupId: NodeId): Record<NodeId, FreedGeometry> {
  const doc = docApi.doc;
  const group = doc.nodes[groupId];
  const base = doc.breakpoints[0].id;
  // a group that is itself in a flow hands its children back to that flow
  if (!group?.parent || !isPlaced(resolveStyles(doc, group, base).position)) return {};
  const measured = atEachBreakpoint((bp) => {
    const gel = elementFor(groupId);
    const pel = elementFor(group.parent);
    const gr = gel ? worldRectOf(gel) : null;
    const origin = pel ? paddingOrigin(pel) : null;
    if (!gel || !gr || !origin) return null;
    const turn = nodeRotation(groupId);
    const out: Record<NodeId, { x: number; y: number; w: number; h: number; rot: number; flowed: boolean }> = {};
    for (const id of group.children) {
      const el = elementFor(id);
      const st = resolveStyles(doc, doc.nodes[id], bp);
      const r = (el ? worldRectOf(el) : null) ?? { x: gr.x + gel.clientLeft + (parsePx(st.left) ?? 0), y: gr.y + gel.clientTop + (parsePx(st.top) ?? 0), w: 0, h: 0 };
      const from = rectCenter(r);
      const pivot = rectCenter(gr);
      const v = rotateVec({ x: from.x - pivot.x, y: from.y - pivot.y }, turn);
      out[id] = { x: pivot.x + v.x - r.w / 2 - origin.x, y: pivot.y + v.y - r.h / 2 - origin.y, w: r.w, h: r.h, rot: nodeRotation(id) + turn, flowed: !!r.w && !isPlaced(st.position) };
    }
    return out;
  });
  if (!measured) return {};
  const result: Record<NodeId, FreedGeometry> = {};
  for (const id of group.children) {
    const n = doc.nodes[id];
    const each = <T,>(f: (m: NonNullable<typeof measured>[string][string]) => T) => Object.fromEntries(doc.breakpoints.map((b) => [b.id, f(measured[b.id][id])])) as Record<string, T>;
    const geometry: FreedGeometry = { left: each((m) => `${Math.round(m.x)}px`), top: each((m) => `${Math.round(m.y)}px`) };
    if (doc.breakpoints.some((b) => Math.abs(measured[b.id][id].rot) > 0.05)) geometry.rotate = each((m) => `${Math.round(m.rot * 10) / 10}deg`);
    // sizes that depended on the group (flex children, percentages) are kept as measured
    for (const [prop, side] of [['width', 'w'], ['height', 'h']] as const) {
      if (prop === 'height' && TEXT_TYPES.has(n.type)) continue;
      const depends = doc.breakpoints.some((b) => measured[b.id][id].flowed || resolveStyles(doc, n, b.id)[prop]?.includes('%'));
      if (depends) geometry[prop] = each((m) => `${Math.round(m[side])}px`);
    }
    result[id] = geometry;
  }
  return result;
}

export function ungroupSelection() {
  const ids = selectionTargets();
  const geometry: Record<NodeId, FreedGeometry> = {};
  for (const id of ids) if (docApi.doc.nodes[id].children.length) Object.assign(geometry, freedGeometry(id));
  ungroupNodes(ids, geometry);
}

export function toggleHidden(ids = selectionTargets()) {
  if (!ids.length) return;
  const doc = docApi.doc;
  const anyVisible = ids.some((id) => !doc.nodes[id]?.hidden);
  setNodeFields(ids, { hidden: anyVisible ? true : undefined }, anyVisible ? 'Hide layer' : 'Show layer');
}

export function toggleLocked(ids = selectionTargets()) {
  if (!ids.length) return;
  const doc = docApi.doc;
  const anyUnlocked = ids.some((id) => !doc.nodes[id]?.locked);
  setNodeFields(ids, { locked: anyUnlocked ? true : undefined }, anyUnlocked ? 'Lock layer' : 'Unlock layer');
}

/**
 * Arrow-key nudge: absolute nodes move by `step` px (one coalesced history entry
 * per burst); flow children reorder along their parent's main axis.
 */
export function nudge(dx: number, dy: number, opts: { reorderOnly?: boolean } = {}) {
  const ids = selectionTargets().filter((id) => !docApi.doc.nodes[id]?.locked);
  if (!ids.length) return;
  const doc = docApi.doc;
  const bp = uiApi.state.breakpoint;
  const abs: NodeId[] = [];
  const flow: NodeId[] = [];
  for (const id of ids) {
    const el = elementFor(id);
    // a hidden layer has no element: go by its style
    if (el ? isAbsoluteEl(el) : isPlaced(resolveStyles(doc, doc.nodes[id], bp).position)) abs.push(id);
    else flow.push(id);
  }
  if (abs.length && !opts.reorderOnly) {
    const starts = abs.map((id) => {
      const st = resolveStyles(doc, doc.nodes[id], bp);
      let left = parsePx(st.left);
      let top = parsePx(st.top);
      if (left == null || top == null) {
        const r = rectInParent(id);
        left ??= r?.x ?? 0;
        top ??= r?.y ?? 0;
      }
      return { id, left, top };
    });
    docApi.mutate(
      'Nudge',
      (d) => {
        for (const s of starts) {
          const n = d.nodes[s.id];
          if (dx) writeStyle(n, bp, 'left', `${Math.round(s.left + dx)}px`);
          if (dy) writeStyle(n, bp, 'top', `${Math.round(s.top + dy)}px`);
        }
      },
      { coalesceKey: `nudge:${abs.join(',')}` },
    );
  }
  if (flow.length) {
    const parentId = doc.nodes[flow[0]].parent;
    const pel = elementFor(parentId);
    if (!parentId || !pel || flow.some((id) => doc.nodes[id].parent !== parentId)) return;
    const { layout } = flowLayoutOf(pel);
    const row = layout.direction.startsWith('row');
    const reverse = layout.direction.endsWith('reverse');
    let dir = row ? Math.sign(dx) : Math.sign(dy);
    if (!dir) return;
    if (reverse) dir = -dir;
    docApi.mutate(
      'Reorder',
      (d) => {
        const p = d.nodes[parentId];
        const order = dir > 0 ? [...flow].sort((a, b) => p.children.indexOf(b) - p.children.indexOf(a)) : [...flow].sort((a, b) => p.children.indexOf(a) - p.children.indexOf(b));
        for (const id of order) {
          const i = p.children.indexOf(id);
          const j = i + dir;
          if (j < 0 || j >= p.children.length || flow.includes(p.children[j])) continue;
          p.children.splice(i, 1);
          p.children.splice(j, 0, id);
        }
      },
      { coalesceKey: `reorder:${flow.join(',')}` },
    );
  }
}

export function canGroup(): boolean {
  const ids = selectionTargets();
  if (!ids.length) return false;
  const p = docApi.doc.nodes[ids[0]].parent;
  return ids.every((id) => docApi.doc.nodes[id].parent === p);
}

export function canUngroup(): boolean {
  return selectionTargets().some((id) => (docApi.doc.nodes[id]?.children.length ?? 0) > 0);
}

export function isRootSelected(): boolean {
  const r = currentRootId();
  return !!r && uiApi.state.selection.includes(r);
}
