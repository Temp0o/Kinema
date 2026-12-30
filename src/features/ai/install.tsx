/**
 * AI module installer: commands (`ai.open`, `ai.editSelection`, `ai.animateSelection`)
 * and a dev/test hook.
 */
import { Sparkles, Pencil, Clapperboard } from 'lucide-react';
import { toast } from 'sonner';
import { useUI } from '@/core/store/uiStore';
import { platform } from '@/platform';
import { registerCommands } from '@/features/shortcuts/shortcuts';
import { openAI, useAI } from './aiStore';

const inEditor = () => useUI.getState().route === 'editor';
const hasSel = () => inEditor() && useUI.getState().selection.length > 0;

export function installAI() {
  // A running generation belongs to the page/project it was started on: switching away cancels it
  // instead of dropping the result into whatever is open when it finishes. The card, prompt and log
  // belong to the project too.
  let project = useUI.getState().projectId;
  const offSwitch = useUI.subscribe((s, p) => {
    if (s.projectId === p.projectId && s.activePageId === p.activePageId && s.editingComponentId === p.editingComponentId && s.route === p.route) return;
    // leaving for the home screen keeps everything until a different project is opened
    const other = !!s.projectId && !!project && s.projectId !== project;
    project = s.projectId ?? project;
    if (useAI.getState().run.status === 'running') {
      const why = 'You switched away while the AI was working, so nothing was changed.';
      useAI.getState().cancel(why);
      toast.info('AI stopped', { description: why });
    }
    if (other) useAI.getState().reset();
  });
  // Desktop: get the local model ready in the background, once the window has settled.
  const boot = platform.localAi ? setTimeout(() => void useAI.getState().connect(), 1500) : undefined;
  const offCommands = registerCommands([
    { id: 'ai.open', title: 'Ask AI…', group: 'AI', shortcut: 'Mod+I', icon: <Sparkles />, allowInInput: true, when: inEditor, run: () => openAI(), keywords: ['generate', 'ollama', 'assistant'] },
    { id: 'ai.editSelection', title: 'AI: edit selection', group: 'AI', icon: <Pencil />, when: hasSel, run: () => openAI('edit'), keywords: ['rewrite', 'change', 'restyle'] },
    { id: 'ai.animateSelection', title: 'AI: animate selection', group: 'AI', icon: <Clapperboard />, when: hasSel, run: () => openAI('animate'), keywords: ['motion'] },
  ]);
  return () => {
    clearTimeout(boot);
    offSwitch();
    offCommands();
  };
}
