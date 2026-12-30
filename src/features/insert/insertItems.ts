/** Building and inserting library items (catalog sections/components and icons). */
import { buildCatalogItem, type CatalogCategoryId, type CatalogItem } from '@/core/catalog';
import { createNode } from '@/core/model/factory';
import { docApi } from '@/core/store/docStore';
import { measureItem } from './ItemPreview';
import { insertSection, insertSubtrees, revealNode, sectionPlacement, type Subtree } from './placement';
import { uiApi } from '@/core/store/uiStore';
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

/** The Library's "Sections": page blocks, never put inside one another. */
export const SECTION_CATS: CatalogCategoryId[] = ['hero', 'navigation', 'content', 'cards', 'forms', 'feedback', 'data'];

export function insertCatalogItem(item: CatalogItem) {
  const sub = buildItem(item);
  if (!SECTION_CATS.includes(item.category)) return void insertSubtrees([{ sub, size: measureItem(item) }], { label: `Insert ${item.name}` });
  const root = sub.nodes[sub.rootId].styles.base;
  // small widgets without a width of their own stay their own size instead of stretching
  if (!root.width && !root['max-width']) root.width = 'fit-content';
  insertSection(sub, sectionPlacement(), `Insert ${item.name}`);
  uiApi.state.select([sub.rootId]);
  revealNode(sub.rootId, true);
}

export function insertIcon(entry: IconEntry) {
  insertSubtrees([{ sub: iconSubtree(entry), size: { w: 48, h: 48 } }], { label: `Insert ${entry.name} icon` });
}
