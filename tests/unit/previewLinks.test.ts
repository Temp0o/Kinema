import { describe, expect, it, vi } from 'vitest';
import { resolveLink } from '@/features/preview/frameGuard';

const files = () => ['index.html', 'about.html'];

describe('preview links', () => {
  it('classifies hrefs', () => {
    expect(resolveLink('#', files)).toEqual({ kind: 'scroll', hash: '#' });
    expect(resolveLink('#team', files)).toEqual({ kind: 'scroll', hash: '#team' });
    expect(resolveLink('about.html', files)).toEqual({ kind: 'page', file: 'about.html', hash: '' });
    expect(resolveLink('./about.html#team', files)).toEqual({ kind: 'page', file: 'about.html', hash: '#team' });
    expect(resolveLink('HTTPS://a.b/#x', files)).toEqual({ kind: 'external', url: 'HTTPS://a.b/#x' });
    expect(resolveLink('mailto:a@b.c', files)).toEqual({ kind: 'external', url: 'mailto:a@b.c' });
    for (const href of ['', '  ', 'pricing', '/', '../x', '?a=1', '//evil.test', 'file:///etc', 'javascript:alert(1)', './']) expect(resolveLink(href, files)).toEqual({ kind: 'none' });
  });

  it('does not compile the site for in-page and external links', () => {
    const spy = vi.fn(files);
    ['#', '#a', '', 'https://a.b', 'mailto:a@b.c'].forEach((h) => resolveLink(h, spy));
    expect(spy).not.toHaveBeenCalled();
  });
});
