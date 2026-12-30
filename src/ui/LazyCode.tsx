/** The code editor and viewer (CodeMirror), loaded the first time one is shown. */
import { lazy, Suspense, type ComponentProps } from 'react';
import type { CodeEditor as Editor } from '@/features/properties/CodeEditor';
import type { CodeViewer as Viewer } from '@/features/export/CodeViewer';

const LazyEditor = lazy(() => import('@/features/properties/CodeEditor').then((m) => ({ default: m.CodeEditor })));
const LazyViewer = lazy(() => import('@/features/export/CodeViewer').then((m) => ({ default: m.CodeViewer })));

export function CodeEditor(props: ComponentProps<typeof Editor>) {
  return (
    <Suspense fallback={<div style={{ minHeight: props.minHeight ?? 120 }} aria-busy />}>
      <LazyEditor {...props} />
    </Suspense>
  );
}

export function CodeViewer(props: ComponentProps<typeof Viewer>) {
  return (
    <Suspense fallback={<div style={{ flex: 1 }} aria-busy />}>
      <LazyViewer {...props} />
    </Suspense>
  );
}
