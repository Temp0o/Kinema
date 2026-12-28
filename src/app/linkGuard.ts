/**
 * The editor itself has no real links: every `<a>` in the window is design content (canvas text,
 * inline SVG, the streaming AI preview). Following one would open the user's browser or navigate
 * the app away, so clicks on them only ever select or edit. Preview runs in its own document and
 * is not affected.
 */
export function installLinkGuard(): () => void {
  const onClick = (e: MouseEvent) => {
    // composedPath also sees through the shadow roots used by live previews
    if (e.composedPath().some((t) => t instanceof Element && t.localName === 'a')) e.preventDefault();
  };
  window.addEventListener('click', onClick, true);
  window.addEventListener('auxclick', onClick, true); // middle click
  return () => {
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('auxclick', onClick, true);
  };
}
