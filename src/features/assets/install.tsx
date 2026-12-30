import { Eraser, Upload } from 'lucide-react';
import { useAssetUrls } from '@/core/assets/assetStore';
import { useDoc } from '@/core/store/docStore';
import { useUI } from '@/core/store/uiStore';
import { registerCommands } from '@/features/shortcuts/shortcuts';
import { pickAndImport, refreshAssetUrl, useAssetsUI } from './assetActions';

/**
 * Keep the loaded URLs in step with the document: a deleted asset disappears from the canvas (and
 * comes back on undo), a replaced file (or its undo) shows the right bytes.
 */
function syncAssetUrls() {
  const parked = new Map<string, string>();
  let parkedFor: string | null = null;
  return useDoc.subscribe((s, p) => {
    if (s.doc.assets === p.doc.assets) return;
    const projectId = useUI.getState().projectId;
    if (projectId !== parkedFor) parked.clear(); // URLs belong to one project
    parkedFor = projectId;
    const { urls, setUrl } = useAssetUrls.getState();
    for (const id of Object.keys(p.doc.assets)) {
      if (s.doc.assets[id] || !urls[id]) continue;
      parked.set(id, urls[id]);
      useAssetUrls.setState((u) => ({ urls: Object.fromEntries(Object.entries(u.urls).filter(([k]) => k !== id)) }));
    }
    for (const [id, asset] of Object.entries(s.doc.assets)) {
      const before = p.doc.assets[id];
      const url = parked.get(id);
      if (!before && url) setUrl(id, url);
      else if (before && before.path !== asset.path && projectId) void refreshAssetUrl(projectId, asset);
    }
  });
}

/** Registers asset commands (command palette) and keeps asset URLs current. */
export function installAssets() {
  const stopSync = syncAssetUrls();
  const inEditor = () => useUI.getState().route === 'editor';
  const unregister = registerCommands([
    { id: 'assets.import', title: 'Import assets…', group: 'Assets', icon: <Upload />, keywords: ['image', 'svg', 'font', 'upload', 'file'], when: inEditor, run: () => void pickAndImport() },
    {
      id: 'assets.cleanup',
      title: 'Clean up unused asset files…',
      group: 'Assets',
      icon: <Eraser />,
      keywords: ['delete', 'unused', 'storage'],
      when: inEditor,
      run: () => {
        useUI.getState().set({ leftTab: 'assets' });
        useAssetsUI.getState().set({ cleanupOpen: true });
      },
    },
  ]);
  return () => {
    stopSync();
    unregister();
  };
}
