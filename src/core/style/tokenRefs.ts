/** Find and rewrite `var(--k-name)` references wherever a document can hold them. */
import type { KDocument } from '@/core/model/types';

/** A whole `var(--k-name, fallback)` call; the fallback may nest two levels of parentheses. */
const wholeRef = (name: string) => new RegExp(`var\\(\\s*--k-${name}\\s*(?:,(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*)?\\)`, 'g');
/** Just the name, keeping any fallback. */
const nameRef = (name: string) => new RegExp(`var\\(\\s*--k-${name}(?=\\s*[,)])`, 'g');

/** Replace in styles, states, rich text, SVG markup, keyframes, tokens and custom CSS. Returns the count. */
function replaceStrings(d: KDocument, re: RegExp, to: string): number {
  let count = 0;
  const walk = (o: object) => {
    const rec = o as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      const v = rec[key];
      if (typeof v === 'string') {
        if (!v.includes('--k-')) continue;
        const next = v.replace(re, () => (count++, to));
        if (next !== v) rec[key] = next;
      } else if (v && typeof v === 'object') walk(v);
    }
  };
  for (const part of [d.nodes, d.components, d.settings, d.tokens]) if (part) walk(part);
  return count;
}

export const renameTokenRefs = (d: KDocument, from: string, to: string) => replaceStrings(d, nameRef(from), `var(--k-${to}`);

/** Swap every reference for a literal value, e.g. before the token is removed. */
export const inlineTokenRefs = (d: KDocument, name: string, value: string) => replaceStrings(d, wholeRef(name), value);
