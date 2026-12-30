/**
 * Live preview: the compiled site rendered in an iframe inside a device frame.
 * Re-compiles (debounced) as the document changes, swapping between two
 * iframes so updates don't flash and the scroll position is kept. Real hover,
 * click and scroll triggers work because it runs the exported code itself.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ExternalLink, Laptop, Monitor, RefreshCw, RotateCw, Smartphone, Tablet, FileText } from 'lucide-react';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { useAssetUrls } from '@/core/assets/assetStore';
import { Button, IconButton, NumberField, Segmented, Select } from '@/ui/primitives';
import { compileSiteText } from '@/core/export';
import { activePageId, openInBrowser, previewOptions, siteTitle } from '@/features/export/exportService';
import { BOOT_EVENT, guardDocument, isPreviewFrame, resolveLink, scrollToHash, withBootScript } from './frameGuard';
import './preview.css';

type Device = 'desktop' | 'laptop' | 'tablet' | 'mobile' | 'custom';
const DEVICES: Record<Exclude<Device, 'custom'>, { w: number; h: number; label: string }> = {
  desktop: { w: 1440, h: 900, label: 'Desktop' },
  laptop: { w: 1280, h: 800, label: 'Laptop' },
  tablet: { w: 768, h: 1024, label: 'Tablet' },
  mobile: { w: 390, h: 844, label: 'Mobile' },
};
const CHROME_H = 34;
const PAD = 28;

export function PreviewDialog() {
  const open = useUI((s) => s.previewOpen);
  return open ? <Preview /> : null;
}

/**
 * The app's CSP has no `'unsafe-inline'` for scripts (srcdoc frames inherit it), so the
 * exported page's inline runtime is moved into a blob: script for the preview.
 */
const previewBlobs: string[] = [];
export function externalizeInlineScript(html: string): string {
  if (typeof URL.createObjectURL !== 'function') return html;
  return html.replace(/<script>([\s\S]*?)<\/script>(?=\s*<\/body>)/, (_m, js: string) => {
    const url = URL.createObjectURL(new Blob([js.replace(/<\\\/script/gi, '</script')], { type: 'text/javascript' }));
    previewBlobs.push(url);
    while (previewBlobs.length > 6) URL.revokeObjectURL(previewBlobs.shift()!);
    return `<script src="${url}"></script>`;
  });
}

/** The compiled page as the preview frame gets it (the exported files never contain these changes). */
const previewHtml = (html: string) => withBootScript(externalizeInlineScript(html));

function compilePage(pageId: string | null): { html: string; file: string } {
  const doc = useDoc.getState().doc;
  const r = compileSiteText(doc, previewOptions({ pageIds: pageId ? [pageId] : undefined, title: siteTitle() }));
  return { html: (r.files[0]?.data as string) ?? '', file: r.pages[0]?.file ?? 'index.html' };
}

/** Editor shortcuts (Delete, arrows…) must not act on the hidden canvas, but leaving Preview must work. */
function keepFromEditor(e: React.KeyboardEvent) {
  if (e.key !== 'Escape' && !(e.altKey && /^Digit[1-3]$/.test(e.code))) e.stopPropagation();
}

function Preview() {
  const pages = useDoc((s) => s.doc.pages);
  const [pageId, setPageId] = useState<string | null>(() => activePageId());
  const [device, setDevice] = useState<Device>(() => {
    const w = useUI.getState().canvasWidth;
    return w <= 480 ? 'mobile' : w <= 900 ? 'tablet' : 'desktop';
  });
  const [customW, setCustomW] = useState(1024);
  const [landscape, setLandscape] = useState(false);
  const [stage, setStage] = useState({ w: 1200, h: 800 });
  const [active, setActive] = useState(0);
  const [file, setFile] = useState('index.html');
  const stageRef = useRef<HTMLDivElement>(null);
  const frames = [useRef<HTMLIFrameElement>(null), useRef<HTMLIFrameElement>(null)];
  const activeRef = useRef(0);
  const lastHtml = useRef('');
  const pending = useRef<{ resetScroll: boolean; hash?: string } | null>(null);
  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  const strays = useRef<number[]>([]);
  const close = useCallback(() => useUI.getState().set({ previewOpen: false }), []);
  useEffect(() => () => void previewBlobs.splice(0).forEach((u) => URL.revokeObjectURL(u)), []);

  // ── geometry ──
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setStage({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  const isDevice = device === 'tablet' || device === 'mobile';
  const preset = device === 'custom' ? null : DEVICES[device];
  const w = preset ? (isDevice && landscape ? preset.h : preset.w) : customW;
  const availW = Math.max(100, stage.w - PAD * 2);
  const availH = Math.max(100, stage.h - PAD * 2);
  let scale: number;
  let h: number;
  if (isDevice) {
    h = landscape ? preset!.w : preset!.h;
    scale = Math.min(1, availW / w, availH / h);
  } else {
    scale = Math.min(1, availW / w);
    h = Math.round((availH - CHROME_H) / scale);
  }

  // ── loading (double-buffered) ──
  const wire = useCallback(
    (frame: HTMLIFrameElement) => {
      const doc = frame.contentDocument;
      if (!doc) return;
      const follow = (href: string) => {
        const site = () => compileSiteText(useDoc.getState().doc, { title: siteTitle() }).pages;
        const link = resolveLink(href, () => site().map((p) => p.file));
        if (link.kind === 'scroll') scrollToHash(doc, link.hash);
        else if (link.kind === 'external') window.open(link.url, '_blank', 'noopener');
        else if (link.kind === 'page') {
          const target = site().find((p) => p.file === link.file)!;
          if (target.id === pageIdRef.current) return scrollToHash(doc, link.hash || '#');
          pending.current = { resetScroll: true, hash: link.hash };
          setPageId(target.id);
        }
      };
      guardDocument(doc, { follow, escape: close });
    },
    [close],
  );
  // Stable listeners, so re-adding them on every load is a no-op.
  const onBoot = useCallback((e: Event) => wire(e.currentTarget as HTMLIFrameElement), [wire]);
  /** Safety net: a frame that ended up anywhere else gets the preview back (and stays blank if that keeps failing). */
  const onFrameLoad = useCallback((e: Event) => {
    const frame = e.currentTarget as HTMLIFrameElement;
    if (isPreviewFrame(frame)) return;
    const now = Date.now();
    strays.current = [...strays.current.filter((t) => now - t < 10_000), now];
    frame.srcdoc = strays.current.length > 5 ? '' : previewHtml(lastHtml.current);
  }, []);

  const load = useCallback(
    (html: string, resetScroll: boolean, hash = '', attempt = 0): void => {
      const front = frames[activeRef.current].current;
      const backIdx = 1 - activeRef.current;
      const back = frames[backIdx].current;
      if (!back) {
        // the dialog portal mounts its content a frame after us
        if (attempt < 20) requestAnimationFrame(() => html === lastHtml.current && load(html, resetScroll, hash, attempt + 1));
        return;
      }
      const sx = resetScroll ? 0 : (front?.contentWindow?.scrollX ?? 0);
      const sy = resetScroll ? 0 : (front?.contentWindow?.scrollY ?? 0);
      back.addEventListener(BOOT_EVENT, onBoot);
      back.addEventListener('load', onFrameLoad);
      back.onload = () => {
        if (!isPreviewFrame(back)) return; // onFrameLoad is putting the page back
        back.onload = null;
        wire(back);
        back.contentWindow?.scrollTo(sx, sy);
        if (hash && back.contentDocument) scrollToHash(back.contentDocument, hash);
        activeRef.current = backIdx;
        setActive(backIdx);
      };
      back.srcdoc = previewHtml(html);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wire, onBoot, onFrameLoad],
  );

  const refresh = useCallback(
    (force = false) => {
      const { html, file: f } = compilePage(pageId);
      setFile(f);
      const reset = pending.current?.resetScroll ?? false;
      const hash = pending.current?.hash;
      pending.current = null;
      if (!force && html === lastHtml.current) return;
      lastHtml.current = html;
      load(html, reset, hash);
    },
    [pageId, load],
  );

  // page change → immediate; document/asset changes → debounced
  useEffect(() => {
    refresh(true);
  }, [refresh]);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => refresh(), 400);
    };
    const u1 = useDoc.subscribe((s, p) => s.doc !== p.doc && schedule());
    const u2 = useAssetUrls.subscribe((s, p) => s.urls !== p.urls && schedule());
    return () => {
      if (t) clearTimeout(t);
      u1();
      u2();
    };
  }, [refresh]);

  // Escape leaves Preview from anywhere in the window (the iframe has its own listener)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return; // (tooltips mark Escape handled; still leave Preview)
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector('[role="menu"], [role="listbox"], [role="dialog"]:not(.k-tour-card)')) return; // let menus/dialogs close first
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  const pageExists = pages.some((p) => p.id === pageId);
  useEffect(() => {
    if (!pageExists) setPageId(pages[0]?.id ?? null);
  }, [pageExists, pages]);

  const frameStyle = { width: w, height: h, transform: `scale(${scale})` };
  return (
    <div className="k-preview k-preview--inline" role="region" aria-label="Preview" onKeyDown={keepFromEditor}>
          <div className="k-preview__bar">
            <div className="k-preview__group k-no-drag">
              <Select
                value={pageId ?? ''}
                onChange={(v) => {
                  pending.current = { resetScroll: true };
                  setPageId(v);
                }}
                options={pages.map((p) => ({ value: p.id, label: p.name, icon: <FileText /> }))}
                ariaLabel="Page"
                className="k-preview__page"
              />
            </div>
            <div className="k-preview__group k-preview__center k-no-drag">
              <Segmented
                value={device === 'custom' ? '' : device}
                onChange={(v) => setDevice(v as Device)}
                options={[
                  { value: 'desktop', icon: <Monitor />, tooltip: 'Desktop · 1440' },
                  { value: 'laptop', icon: <Laptop />, tooltip: 'Laptop · 1280' },
                  { value: 'tablet', icon: <Tablet />, tooltip: 'Tablet · 768' },
                  { value: 'mobile', icon: <Smartphone />, tooltip: 'Mobile · 390' },
                ]}
              />
              <NumberField
                className="k-preview__width"
                value={w}
                min={240}
                max={3840}
                precision={0}
                suffix="px"
                label="W"
                labelTitle="Viewport width"
                onChange={(v) => {
                  setCustomW(Math.round(v));
                  setDevice('custom');
                  setLandscape(false);
                }}
              />
              <IconButton label={landscape ? 'Portrait' : 'Landscape'} disabled={!isDevice} active={landscape && isDevice} onClick={() => setLandscape((l) => !l)}>
                <RotateCw />
              </IconButton>
              <span className="k-preview__meta">
                {w} × {h} · {Math.round(scale * 100)}%
              </span>
            </div>
            <div className="k-preview__group k-preview__right k-no-drag">
              <Button variant="ghost" icon={<RefreshCw />} onClick={() => refresh(true)}>
                Replay
              </Button>
              <Button variant="ghost" icon={<ExternalLink />} onClick={() => void openInBrowser({ pageIds: pageId ? [pageId] : undefined, title: siteTitle() })}>
                Open in browser
              </Button>
            </div>
          </div>
          <div className="k-preview__stage" ref={stageRef}>
            <div
              className="k-preview__device"
              data-kind={isDevice ? 'device' : 'browser'}
              style={{ width: w * scale, height: h * scale + (isDevice ? 0 : CHROME_H) }}
            >
              {!isDevice && (
                <div className="k-preview__chrome">
                  <span className="k-preview__dots">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="k-preview__url">{file}</span>
                </div>
              )}
              <div className="k-preview__viewport" style={{ width: w * scale, height: h * scale }}>
                {[0, 1].map((i) => (
                  <iframe
                    key={i}
                    ref={frames[i]}
                    title={i === active ? 'Page preview' : 'Page preview (loading)'}
                    className="k-preview__frame"
                    data-active={i === active ? 'true' : undefined}
                    aria-hidden={i !== active}
                    tabIndex={i === active ? 0 : -1}
                    sandbox="allow-scripts allow-same-origin allow-forms"
                    style={frameStyle}
                  />
                ))}
              </div>
            </div>
          </div>
    </div>
  );
}
