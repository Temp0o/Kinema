/**
 * html-to-image copies the computed style of every element it clones, so a snapshot of a long
 * page blocks the UI in proportion to the whole page even when most of it is cropped away.
 * This filter drops elements that start below the captured area.
 */
export function cropFilter(root: HTMLElement, cropHeight: number): (node: Node) => boolean {
  const rootRect = root.getBoundingClientRect();
  // client rects are zoomed by the canvas viewport; offsetHeight is not
  const zoom = root.offsetHeight ? rootRect.height / root.offsetHeight : 1;
  const limit = rootRect.top + cropHeight * (zoom || 1);
  return (node) => {
    if (node === root || !(node instanceof Element)) return true;
    const r = node.getBoundingClientRect();
    // boxes without a size (<style>, <defs>, display: contents…) may still matter
    if (!r.width && !r.height) return true;
    return r.top <= limit;
  };
}
