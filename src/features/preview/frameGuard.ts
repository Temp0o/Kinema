/**
 * Keeps the preview's srcdoc frame on the page it was given.
 *
 * A srcdoc document resolves relative URLs against its *parent*, i.e. Kinema's own index.html, so an
 * unguarded `<a href="#">` (or an empty href, a relative path, a form post, `location = …`) would load
 * the Kinema app inside the preview. The guard is installed by a tiny script at the top of the
 * preview's <head> (see `withBootScript`), so it is in place before the page can be clicked.
 */

/** Fired on the <iframe> element, synchronously, before any of the page's body is parsed. */
export const BOOT_EVENT = 'kinema-preview-boot';

let bootUrl: string | null = null;
/** Preview-only: adds the boot script to a compiled page (as a blob, the app's CSP forbids inline scripts). */
export function withBootScript(html: string): string {
  if (typeof URL.createObjectURL !== 'function') return html;
  bootUrl ??= URL.createObjectURL(new Blob([`window.frameElement.dispatchEvent(new Event('${BOOT_EVENT}'));`], { type: 'text/javascript' }));
  return html.replace(/<head>/i, (m) => `${m}<script src="${bootUrl}"></script>`);
}

export type LinkTarget =
  | { kind: 'scroll'; hash: string }
  | { kind: 'page'; file: string; hash: string }
  | { kind: 'external'; url: string }
  | { kind: 'none' };

/** What following `raw` means inside the preview. `files` lists the site's page files (only read for relative links). */
export function resolveLink(raw: string, files: () => string[]): LinkTarget {
  const href = raw.trim();
  if (!href) return { kind: 'none' };
  if (href.startsWith('#')) return { kind: 'scroll', hash: href };
  if (/^(https?:|mailto:)/i.test(href)) return { kind: 'external', url: href };
  const [, path, hash] = /^(?:\.\/)?([^#]*)(.*)$/s.exec(href)!;
  return files().includes(path) ? { kind: 'page', file: path, hash } : { kind: 'none' };
}

/** `#` / `#top` → top of the page, `#id` → that element (nothing when it does not exist), as browsers do. */
export function scrollToHash(doc: Document, hash: string): void {
  const raw = hash.replace(/^#/, '');
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {
    /* malformed escape: use it as written */
  }
  const el = raw ? (doc.getElementById(raw) ?? doc.getElementById(id) ?? doc.getElementsByName(id)[0]) : null;
  if (el) el.scrollIntoView();
  else if (!raw || id.toLowerCase() === 'top') doc.defaultView?.scrollTo({ top: 0 });
}

/** The href of the link an event happened in: HTML <a>/<area> and SVG <a>, including xlink:href. */
function linkHref(e: Event): string | null {
  for (const t of e.composedPath()) {
    const el = t as Element;
    if (el.nodeType !== 1 || !/^(a|area)$/i.test(el.localName)) continue;
    const href = el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? el.getAttribute('xlink:href');
    if (href != null) return href;
  }
  return null;
}

interface NavigateEventLike extends Event {
  destination: { url: string };
}

const guarded = new WeakSet<Document>();

/** Install the guard on a preview document (idempotent). `follow` receives the raw href of links the page did not cancel. */
export function guardDocument(doc: Document, on: { follow: (href: string) => void; escape: () => void }): void {
  const win = doc.defaultView;
  if (!win || guarded.has(doc)) return;
  guarded.add(doc);

  const onLink = (e: MouseEvent) => {
    if (e.type === 'auxclick' && e.button !== 1) return; // right click only opens the context menu
    const href = linkHref(e);
    if (href == null) return;
    // Cancel in the capture phase so nothing the page does (stopPropagation, throwing) can let the
    // navigation through, while still noticing when the page itself cancels the click.
    let cancelledByPage = false;
    e.preventDefault();
    e.preventDefault = () => void (cancelledByPage = true);
    Object.defineProperty(e, 'defaultPrevented', { configurable: true, get: () => cancelledByPage });
    if (e.type === 'auxclick' && href.trim().startsWith('#')) return; // "open in new tab" of the page itself
    setTimeout(() => !cancelledByPage && on.follow(href), 0); // after the page's own handlers
  };
  win.addEventListener('click', onLink, true);
  win.addEventListener('auxclick', onLink, true);
  win.addEventListener('submit', (e) => e.preventDefault(), true);
  // Escape, or Alt+3 (the shortcut that opened Preview) with the focus inside the page
  win.addEventListener('keydown', (e) => (e.key === 'Escape' || (e.altKey && e.code === 'Digit3')) && on.escape());

  // Everything else that can navigate (`location = …`, form.submit(), …).
  const nav = (win as unknown as { navigation?: EventTarget }).navigation;
  nav?.addEventListener('navigate', (ev) => {
    const e = ev as NavigateEventLike;
    const { url } = e.destination;
    if (/^about:srcdoc([?#]|$)/i.test(url) || !e.cancelable) return;
    e.preventDefault();
    const at = url.indexOf('#');
    if (at >= 0 && url.slice(0, at) === doc.baseURI.split('#')[0]) scrollToHash(doc, url.slice(at));
  });
}

/** False once a frame shows anything but the preview page it was given (including error pages). */
export function isPreviewFrame(frame: HTMLIFrameElement): boolean {
  try {
    return /^about:srcdoc([?#]|$)/i.test(frame.contentWindow?.location.href ?? '');
  } catch {
    return false; // cross-origin: certainly not ours
  }
}
