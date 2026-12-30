/**
 * Geometry at every breakpoint, read from the live canvas: each breakpoint width is rendered
 * synchronously, measured, and the view put back.
 */
import { flushSync } from 'react-dom';
import type { BreakpointId, NodeId } from '@/core/model/types';
import { docApi } from '@/core/store/docStore';
import { uiApi, useUI } from '@/core/store/uiStore';
import { elementFor, paddingOrigin, worldRectOf } from './measure';

/** `read` runs once per breakpoint. Null when it returns null (the canvas isn't showing the layers). */
export function atEachBreakpoint<T>(read: (bp: BreakpointId) => T | null): Record<BreakpointId, T> | null {
  const { breakpoint, canvasWidth, viewport } = uiApi.state;
  const out: Record<BreakpointId, T> = {};
  try {
    for (const bp of docApi.doc.breakpoints) {
      flushSync(() => useUI.setState({ breakpoint: bp.id, canvasWidth: bp.width }));
      const value = read(bp.id);
      if (value === null) return null;
      out[bp.id] = value;
    }
  } finally {
    flushSync(() => useUI.setState({ breakpoint, canvasWidth }));
    // the canvas refits when its width changes; this runs after that and keeps the user's view
    requestAnimationFrame(() => useUI.setState({ viewport }));
  }
  return out;
}

/** Current left/top of layers relative to a (new) parent, per breakpoint, before moving them into it. */
export function offsetsInParent(parentId: NodeId, ids: NodeId[]): Record<BreakpointId, Record<NodeId, { x: number; y: number }>> | null {
  return atEachBreakpoint(() => {
    const parent = elementFor(parentId);
    const origin = parent ? paddingOrigin(parent) : null;
    if (!origin) return null;
    const out: Record<NodeId, { x: number; y: number }> = {};
    for (const id of ids) {
      const el = elementFor(id);
      const r = el ? worldRectOf(el) : null;
      if (!el || !r) continue;
      const cs = getComputedStyle(el);
      out[id] = { x: r.x - origin.x - (parseFloat(cs.marginLeft) || 0), y: r.y - origin.y - (parseFloat(cs.marginTop) || 0) };
    }
    return out;
  });
}
