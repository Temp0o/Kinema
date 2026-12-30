/** Building and inserting library items (catalog sections/components and icons). */
import { buildCatalogItem, type CatalogItem } from '@/core/catalog';
import { createNode } from '@/core/model/factory';
import { docApi } from '@/core/store/docStore';
import { measureItem } from './ItemPreview';
import { insertSubtrees, type Subtree } from './placement';
import type { IconEntry } from './iconSet';
import './insert.css';

export function dragChip(label: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'k-dragchip k-app';
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`;
  const span = document.createElement('span');
  span.textContent = label;
  el.appendChild(span);
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 0);
  return el;
}

// ─── Item building ───────────────────────────────────────────────────────────

export function buildItem(item: CatalogItem): Subtree {
  return buildCatalogItem(item, docApi.doc);
}

export function iconSubtree(entry: IconEntry): Subtree {
  const node = createNode('svg', {
    name: (() => {
      const w = entry.label.split(' ')[0].replace(/-/g, ' ');
      return w.charAt(0).toUpperCase() + w.slice(1);
    })(),
    props: { svg: entry.svg() },
    replaceStyles: true,
    styles: { display: 'block', width: '48px', height: '48px', color: 'var(--k-text)' },
  });
  return { rootId: node.id, nodes: { [node.id]: node } };
}

export function insertCatalogItem(item: CatalogItem) {
  const size = measureItem(item);
  insertSubtrees([{ sub: buildItem(item), size }], { label: `Insert ${item.name}` });
}

export function insertIcon(entry: IconEntry) {
  insertSubtrees([{ sub: iconSubtree(entry), size: { w: 48, h: 48 } }], { label: `Insert ${entry.name} icon` });
}
