/** On-demand access to the full icon set (see iconSet.ts). */
import { useEffect, useState } from 'react';
import type { IconEntry } from './iconSet';

let loaded: IconEntry[] | null = null;

export async function loadIcons(): Promise<IconEntry[]> {
  return (loaded ??= (await import('./iconSet')).allIcons());
}

/** The icon set, or null while it loads. */
export function useIcons(): IconEntry[] | null {
  const [icons, setIcons] = useState(loaded);
  useEffect(() => {
    let live = true;
    if (!icons) void loadIcons().then((l) => live && setIcons(l));
    return () => {
      live = false;
    };
  }, [icons]);
  return icons;
}
