/**
 * AI feature state: connection + installed models (auto-detected), persisted
 * settings and per-task model choices, the current run (phase/progress/preview),
 * its outcome, and a session history of prompts.
 */
import { placementFor } from '@/core/ai/apply';
import { create } from 'zustand';
import { toast } from 'sonner';
import { docApi, useDoc } from '@/core/store/docStore';
import { currentRootId } from '@/core/store/actions';
import { useUI } from '@/core/store/uiStore';
import { platform } from '@/platform';
import { runCommand } from '@/features/shortcuts/shortcuts';
import {
  DEFAULT_BASE_URL,
  OllamaError,
  getOllamaBaseUrl,
  isAbortError,
  listModels,
  loadedModels,
  preloadModel,
  pullModel,
  setOllamaBaseUrl,
  showModel,
  version as ollamaVersion,
} from '@/core/ai/ollama';
import { TASKS, bestModel, bestOverall, isCloudModel, recommendModels, type AITask, type Hardware, type ModelInfo } from '@/core/ai/recommend';
import { AIError, MODE_TASK, preloadContext, runAIJob, type AIJob, type AIMode, type AIOutcome, type AIPhase, type AIProgress, type AISettings, type SvgVariant } from '@/core/ai/generate';
import { pageHasContent, type StyleSource } from '@/core/ai/styleContext';
import { aiLabel, insertSvgNode, svgNodeName } from '@/core/ai/apply';
import { captureCanvasImage } from './capture';
import { notifyRunFinished } from './runNotify';

export type ConnectionStatus = 'unknown' | 'checking' | 'connected' | 'offline' | 'empty' | 'error';

export type UiMode = 'page' | 'section' | 'component' | 'edit' | 'animate' | 'svg';

export interface ModelPrefs {
  /** one model for every task */
  single: boolean;
  singleModel?: string;
  tasks: Partial<Record<AITask, string>>;
}

export interface HistoryItem {
  id: number;
  mode: UiMode;
  prompt: string;
  at: number;
  ok: boolean;
}

export type RunStatus = 'idle' | 'running' | 'preview' | 'applied' | 'error' | 'cancelled';

export interface RunState {
  status: RunStatus;
  mode: UiMode | null;
  phase: AIPhase;
  phaseDetail?: string;
  startedAt: number;
  endedAt: number;
  progress: AIProgress | null;
  variants: SvgVariant[];
  /** SVG variant currently chosen in the preview */
  chosen: number;
  outcome: AIOutcome | null;
  error: string | null;
  usedVision: boolean;
  /** when the model last sent something (to say when it has gone quiet) */
  lastAt?: number;
  /** why a run was cancelled, when it wasn't the user's Cancel button */
  note?: string;
  /** job that produced this run (for regenerate) */
  job: AIJob | null;
  /** history entry id of the applied change (to detect "already undone") */
  appliedHistoryId?: number;
  /** human-readable step log of what the AI did (shown in the assistant) */
  log: RunLogEntry[];
}

export interface RunLogEntry {
  /** ms since the run started */
  t: number;
  text: string;
  tone?: 'info' | 'ok' | 'warn' | 'error';
}

const PHASE_TEXT: Record<AIPhase, string> = {
  reading: 'Reading your design and building the prompt',
  loading: 'Loading the model into memory',
  thinking: 'Thinking it through',
  generating: 'Generating',
  building: 'Building layers on the canvas',
  done: 'Done',
};

/** Short label for a phase (top-bar activity indicator). */
export function phaseShortLabel(phase: AIPhase): string {
  switch (phase) {
    case 'reading':
      return 'Preparing';
    case 'loading':
      return 'Loading model';
    case 'thinking':
      return 'Thinking';
    case 'generating':
      return 'Generating';
    case 'building':
      return 'Building';
    default:
      return 'Done';
  }
}

const IDLE_RUN: RunState = {
  status: 'idle', mode: null, phase: 'reading', startedAt: 0, endedAt: 0, progress: null, variants: [], chosen: 0, outcome: null, error: null, usedVision: false, job: null, log: [],
};

export const DEFAULT_SETTINGS: AISettings = { temperature: 0.5, numCtx: 8192, keepAlive: '10m', think: false, autoStart: true };

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem('kinema.ai.' + key);
    return raw == null ? fallback : { ...(typeof fallback === 'object' && fallback ? fallback : {}), ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem('kinema.ai.' + key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

export interface ModelPull {
  model: string;
  received: number;
  total: number;
  /** everything is downloaded; Ollama is checking the file */
  finishing: boolean;
  error?: string;
}

interface AIState {
  baseUrl: string;
  status: ConnectionStatus;
  serverVersion: string | null;
  connectionError: string | null;
  models: ModelInfo[];
  lastChecked: number;
  /** models currently resident in memory (from /api/ps) */
  loaded: string[];
  /** context window each loaded model was loaded with */
  loadedContext: Record<string, number>;
  /** model being pre-loaded into memory right now */
  warming: string | null;
  /** this computer (desktop app only) */
  hardware: Hardware | null;
  /** Ollama is being started by Kinema */
  starting: boolean;
  /** Kinema looked for Ollama on this computer and did not find it */
  notInstalled: boolean;
  /** model download in progress, or the one that failed (`error` set) */
  pull: ModelPull | null;

  settings: AISettings;
  prefs: ModelPrefs;

  mode: UiMode;
  styleSource: StyleSource;
  /** the user picked a style themselves: stop choosing one for them */
  styleChosen: boolean;
  presetId: string;
  prompt: string;
  variants: number;
  focusTick: number;

  run: RunState;
  history: HistoryItem[];

  refresh: (opts?: { quiet?: boolean }) => Promise<void>;
  setBaseUrl: (url: string) => Promise<void>;
  setSettings: (p: Partial<AISettings>) => void;
  setPrefs: (p: Partial<ModelPrefs>) => void;
  setTaskModel: (task: AITask, model: string) => void;
  /** Go back to choosing the best installed model automatically. */
  setAutoModel: (task: AITask) => void;
  /** Connect; start Ollama if it is installed but not running (and allowed), then load the best model. */
  connect: (opts?: { force?: boolean }) => Promise<void>;
  /** Download a model through Ollama (continues an interrupted download). */
  pullModel: (name: string) => Promise<void>;
  cancelPull: () => void;
  /** Refresh which models are loaded in memory. */
  refreshLoaded: () => Promise<void>;
  /** Pre-load a model (or the model for a task) so the next generation starts instantly. */
  warm: (modelOrTask: string) => Promise<void>;
  set: (p: Partial<Pick<AIState, 'mode' | 'styleSource' | 'presetId' | 'prompt' | 'variants' | 'styleChosen'>>) => void;
  focusPrompt: () => void;

  /** `replace`: take the place of the result on the card (Regenerate after an insert). */
  start: (opts?: { regenerate?: boolean; fromHistory?: HistoryItem; replace?: boolean }) => Promise<void>;
  cancel: (note?: string) => void;
  /** Forget what belongs to the project that was just closed. */
  reset: () => void;
  applyVariant: (index?: number) => void;
  discard: () => void;
  undoApplied: () => void;
}

let controller: AbortController | null = null;
let cancelNote: string | undefined;
let refreshing: Promise<void> | null = null;
let connecting: Promise<void> | null = null;
let pulling: AbortController | null = null;

/** Only the standard local address is ours to start; a custom one is managed elsewhere. */
export function isDefaultServer(baseUrl: string): boolean {
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):11434$/i.test(baseUrl);
}
let histSeq = 1;

function loadedState(list: { name: string; contextLength?: number }[]) {
  const loadedContext: Record<string, number> = {};
  for (const m of list) if (m.contextLength) loadedContext[m.name] = m.contextLength;
  return { loaded: list.map((m) => m.name), loadedContext };
}

export const useAI = create<AIState>()((set, get) => ({
  baseUrl: getOllamaBaseUrl(),
  status: 'unknown',
  serverVersion: null,
  connectionError: null,
  models: [],
  loaded: [],
  loadedContext: {},
  warming: null,
  hardware: null,
  starting: false,
  notInstalled: false,
  pull: null,
  lastChecked: 0,

  settings: load('settings', DEFAULT_SETTINGS),
  prefs: load<ModelPrefs>('prefs', { single: false, tasks: {} }),

  mode: 'section',
  styleSource: 'match',
  styleChosen: false,
  presetId: 'midnight',
  prompt: '',
  variants: 1,
  focusTick: 0,

  run: IDLE_RUN,
  history: [],

  async refresh(opts = {}) {
    if (refreshing) return refreshing;
    const baseUrl = getOllamaBaseUrl();
    if (!opts.quiet || get().status === 'unknown') set({ status: 'checking', baseUrl });
    refreshing = (async () => {
      try {
        const ver = await ollamaVersion({ baseUrl }).catch(async (e) => {
          // older servers: fall back to the tags call as the liveness probe
          if (e instanceof OllamaError && e.kind === 'bad-response') return 'unknown';
          throw e;
        });
        const tags = await listModels({ baseUrl });
        const withCaps = await Promise.all(
          tags.map(async (m) => {
            try {
              const d = await showModel(m.name, { baseUrl, digest: m.digest });
              return { ...m, thinkingValues: d.thinkingValues, capabilities: d.capabilities, contextLength: d.contextLength, family: m.family ?? d.family, parameterSize: m.parameterSize ?? d.parameterSize, quantization: m.quantization ?? d.quantization };
            } catch {
              return m;
            }
          }),
        );
        const loaded = await loadedModels({ baseUrl }).catch(() => []);
        set({ baseUrl, status: withCaps.length ? 'connected' : 'empty', serverVersion: ver, connectionError: null, models: withCaps, ...loadedState(loaded), lastChecked: Date.now() });
      } catch (e) {
        const offline = e instanceof OllamaError && (e.kind === 'not-running' || e.kind === 'timeout');
        set({ baseUrl, status: offline ? 'offline' : 'error', connectionError: e instanceof Error ? e.message : String(e), models: [], serverVersion: null, lastChecked: Date.now() });
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  },

  async setBaseUrl(url) {
    setOllamaBaseUrl(url);
    set({ baseUrl: getOllamaBaseUrl() });
    await get().refresh();
  },

  setSettings(p) {
    const settings = { ...get().settings, ...p };
    save('settings', settings);
    set({ settings });
  },

  setPrefs(p) {
    const prefs = { ...get().prefs, ...p };
    save('prefs', prefs);
    set({ prefs });
  },

  setTaskModel(task, model) {
    const prefs = get().prefs;
    get().setPrefs(prefs.single ? { singleModel: model } : { tasks: { ...prefs.tasks, [task]: model } });
    void get().warm(model);
  },

  setAutoModel(task) {
    const prefs = get().prefs;
    get().setPrefs(prefs.single ? { singleModel: undefined } : { tasks: { ...prefs.tasks, [task]: undefined } });
    void get().warm(task);
  },

  connect(opts = {}) {
    connecting ??= (async () => {
      try {
        if (platform.localAi && !get().hardware) {
          const hardware = await platform.localAi.hardware().catch(() => null);
          if (hardware) set({ hardware });
        }
        await get().refresh({ quiet: true });
        const allowed = opts.force || get().settings.autoStart !== false;
        if (get().status === 'offline' && allowed && platform.localAi && isDefaultServer(get().baseUrl)) {
          set({ starting: true });
          const res = await platform.localAi.start().catch(() => 'failed');
          set({ notInstalled: res === 'not-installed' });
          if (res !== 'started' && opts.force) toast.error(res === 'not-installed' ? 'Ollama isn’t installed on this computer' : 'Ollama couldn’t be started', { description: 'Get it from ollama.com/download, or open the Ollama app yourself.' });
          if (res === 'started') {
            const until = Date.now() + 45_000;
            while (Date.now() < until && get().starting) {
              await new Promise((r) => setTimeout(r, 1000));
              if (await ollamaVersion({ baseUrl: get().baseUrl, timeoutMs: 2000 }).catch(() => null)) break;
            }
          }
          await get().refresh({ quiet: true });
        }
      } finally {
        set({ starting: false });
        connecting = null;
      }
      if (get().settings.autoStart !== false || opts.force) void get().warm(MODE_TASK[get().mode]);
    })();
    return connecting;
  },

  async pullModel(name) {
    if (get().pull && !get().pull!.error) return;
    const ctrl = (pulling = new AbortController());
    let sentAt = 0;
    set({ pull: { model: name, received: 0, total: 0, finishing: false } });
    try {
      await pullModel(
        name,
        (p) => {
          const now = Date.now();
          const finishing = p.total > 0 && p.received >= p.total && !/^pulling/i.test(p.status);
          if (now - sentAt < 200 && !finishing) return;
          sentAt = now;
          set({ pull: { model: name, received: p.received, total: p.total, finishing } });
        },
        { baseUrl: get().baseUrl, signal: ctrl.signal },
      );
      set({ pull: null });
      await get().refresh({ quiet: true });
      toast.success(`${name} is ready to use`);
      void get().warm(MODE_TASK[get().mode]);
    } catch (e) {
      const stopped = isAbortError(e);
      const text = e instanceof Error ? e.message : String(e);
      if (stopped) set({ pull: null });
      else set({ pull: { ...get().pull!, finishing: false, error: /no space|disk|enospc/i.test(text) ? 'There is not enough free disk space for this model.' : 'The download was interrupted. What you already have is kept.' } });
      if (!stopped) console.warn('[ai] model download failed:', text);
    }
  },

  cancelPull() {
    pulling?.abort();
    set({ pull: null });
  },

  async refreshLoaded() {
    try {
      const loaded = await loadedModels({ baseUrl: get().baseUrl });
      set(loadedState(loaded));
    } catch {
      /* server gone: keep last known */
    }
  },

  async warm(modelOrTask) {
    const s = get();
    if (s.status !== 'connected') return;
    const model = (TASKS as readonly string[]).includes(modelOrTask) ? resolveModel(modelOrTask as AITask) : modelOrTask;
    if (!model || s.loaded.includes(model) || s.warming === model || s.run.status === 'running') return;
    const info = s.models.find((m) => m.name === model);
    if (info && isCloudModel(info)) return;
    set({ warming: model });
    try {
      const numCtx = preloadContext(s.mode, s.settings, info?.contextLength);
      await preloadModel(model, { baseUrl: s.baseUrl, keepAlive: s.settings.keepAlive || undefined, numCtx });
      set((st) => ({ loaded: st.loaded.includes(model) ? st.loaded : [...st.loaded, model] }));
    } catch {
      /* best effort — the first generation will load it */
    } finally {
      if (get().warming === model) set({ warming: null });
      void get().refreshLoaded();
    }
  },

  set: (p) => set(p),
  focusPrompt: () => set((s) => ({ focusTick: s.focusTick + 1 })),

  async start(opts = {}) {
    const s = get();
    if (s.run.status === 'running') return;
    const hist = opts.fromHistory;
    const uiMode = hist?.mode ?? s.mode;
    const prompt = (hist?.prompt ?? s.prompt).trim();
    const regenerate = !!opts.regenerate;
    const mode: AIMode = uiMode === 'edit' && regenerate ? 'regenerate' : uiMode;
    if (!prompt && mode !== 'animate' && mode !== 'regenerate') {
      set({ run: { ...IDLE_RUN, status: 'error', error: 'Describe what you want first.' } });
      return;
    }
    const sel = useUI.getState().selection;
    const inserting = mode === 'page' || mode === 'section' || mode === 'component';
    // Regenerate: same spot as the run it replaces, not wherever the selection is now
    const prev = opts.replace && s.run.outcome?.kind === 'inserted' && s.run.job?.mode === mode ? { job: s.run.job, outcome: s.run.outcome } : null;
    if ((mode === 'edit' || mode === 'regenerate' || mode === 'animate') && !sel.length) {
      set({ run: { ...IDLE_RUN, status: 'error', error: 'Select a layer on the canvas first.' } });
      return;
    }
    if (hist) set({ mode: hist.mode, prompt: hist.prompt });

    const task = MODE_TASK[mode];
    const model = resolveModel(task);
    if (!model) {
      set({ run: { ...IDLE_RUN, status: 'error', error: s.status === 'connected' ? 'No suitable model installed. Pull one (see the suggestions below).' : 'Ollama is not connected.' } });
      return;
    }
    const info = get().models.find((m) => m.name === model);
    const doc = docApi.doc;
    const wantsVision = !!info?.capabilities?.includes('vision') && s.styleSource === 'match' && pageHasContent(doc, currentRootId()) && mode !== 'animate' && mode !== 'svg';
    const job: AIJob = {
      mode,
      prompt,
      model,
      modelLoaded: get().loaded.includes(model),
      capabilities: info?.capabilities,
      contextLength: info?.contextLength,
      loadedContext: get().loaded.includes(model) ? get().loadedContext[model] : undefined,
      alwaysThinks: !!info?.thinkingValues?.length && !info.thinkingValues.includes(false),
      styleSource: s.styleSource,
      presetId: s.presetId,
      settings: s.settings,
      variants: s.variants,
      selection: [...sel],
      // decided now: the selection may move on while the model is writing
      place: prev ? prev.job.place : inserting || mode === 'svg' ? placementFor(mode as 'page' | 'section' | 'component' | 'svg') : undefined,
      replace: prev && inserting ? { historyId: prev.outcome.historyId, rootIds: prev.outcome.rootIds } : undefined,
      captureImage: wantsVision ? captureCanvasImage : undefined,
    };

    controller = new AbortController();
    const ctl = controller;
    const startedAt = Date.now();
    const firstLog: RunLogEntry[] = [
      { t: 0, text: `Using ${model}${job.modelLoaded ? ' (already loaded)' : ''} for ${MODE_DESCRIPTION[mode]}` },
      ...(sel.length && (mode === 'edit' || mode === 'regenerate' || mode === 'animate') ? [{ t: 0, text: `Working on ${sel.length} selected layer${sel.length > 1 ? 's' : ''}` }] : []),
    ];
    cancelNote = undefined;
    set({ run: { ...IDLE_RUN, status: 'running', mode: uiMode, startedAt, lastAt: startedAt, phase: 'reading', job, log: firstLog } });
    const patch = (p: Partial<RunState>) => set((st) => (st.run.startedAt === startedAt ? { run: { ...st.run, ...p } } : st));
    const log = (text: string, tone?: RunLogEntry['tone']) =>
      set((st) => {
        if (st.run.startedAt !== startedAt) return st;
        const last = st.run.log[st.run.log.length - 1];
        if (last?.text === text) return st;
        return { run: { ...st.run, log: [...st.run.log, { t: Date.now() - startedAt, text, tone }].slice(-40) } };
      });
    const histId = histSeq++;
    const item: HistoryItem = { id: histId, mode: uiMode, prompt: prompt || (uiMode === 'edit' ? (regenerate ? 'Regenerate selection' : 'Edit selection') : uiMode === 'animate' ? 'Animate selection' : ''), at: Date.now(), ok: false };

    try {
      const outcome = await runAIJob(
        job,
        {
          onPhase: (phase, detail) => {
            patch({ phase, phaseDetail: detail, lastAt: Date.now() });
            if (phase !== 'done') log(detail && phase !== 'loading' ? `${PHASE_TEXT[phase]} — ${detail.replace(/…$/, '')}` : PHASE_TEXT[phase], detail?.includes('retry') ? 'warn' : undefined);
          },
          onProgress: (progress) => patch({ progress, lastAt: Date.now() }),
          onVariant: (v) => {
            set((st) => ({ run: { ...st.run, variants: [...st.run.variants, v], chosen: st.run.variants.length === 0 ? v.index : st.run.chosen } }));
            log(`Variant ${v.index + 1} ready`, 'ok');
          },
          onImageAttached: () => {
            patch({ usedVision: true });
            log('Attached a screenshot of the canvas so the model can match your style');
          },
        },
        ctl.signal,
      );
      item.ok = true;
      const st = outcome.stats;
      if (st?.tokens) log(`Received ${st.tokens.toLocaleString()} tokens${st.tokensPerSecond ? ` at ${st.tokensPerSecond.toFixed(0)} tok/s` : ''}${st.attempts > 1 ? ` after ${st.attempts} attempts` : ''}`);
      for (const w of ('warnings' in outcome ? outcome.warnings : []).slice(0, 4)) log(w, 'warn');
      log(outcomeText(outcome), 'ok');
      if (outcome.kind === 'svg') {
        patch({ status: 'preview', outcome, variants: outcome.variants, endedAt: Date.now(), phase: 'done' });
      } else {
        patch({ status: 'applied', outcome, endedAt: Date.now(), phase: 'done', appliedHistoryId: 'historyId' in outcome ? outcome.historyId : undefined });
        if (outcome.kind === 'animated') {
          // immediate live preview of the new motion
          try {
            useUI.getState().select(outcome.targets);
            requestAnimationFrame(() => runCommand('anim.playSelection'));
          } catch {
            /* optional */
          }
        }
      }
    } catch (e) {
      if (isAbortError(e) || ctl.signal.aborted) {
        // keep finished SVG variants if any
        const keep = get().run.variants;
        log(keep.length ? `Stopped — kept ${keep.length} finished variant${keep.length > 1 ? 's' : ''}` : 'Cancelled — nothing was changed', 'warn');
        patch({ status: keep.length ? 'preview' : 'cancelled', endedAt: Date.now(), error: null, note: cancelNote });
      } else {
        const msg = e instanceof AIError || e instanceof OllamaError ? e.message : e instanceof Error ? e.message : String(e);
        log(msg, 'error');
        patch({ status: 'error', error: msg, endedAt: Date.now() });
        if (e instanceof OllamaError) void get().refresh({ quiet: true });
      }
    } finally {
      if (controller === ctl) controller = null;
      if (get().run.startedAt === startedAt) notifyRunFinished(get().run, get().run.outcome ? outcomeText(get().run.outcome!) : '');
      set((st) => ({ history: [item, ...st.history.filter((h) => !(h.mode === item.mode && h.prompt === item.prompt))].slice(0, 20) }));
    }
  },

  cancel(note) {
    cancelNote = note;
    controller?.abort();
  },

  reset() {
    controller?.abort();
    set({ run: IDLE_RUN, prompt: '', styleChosen: false });
  },

  applyVariant(index) {
    const { run, prompt } = get();
    const v = run.variants[index ?? run.chosen];
    if (!v) return;
    const label = aiLabel(run.job?.prompt || prompt, 'Logo');
    const id = insertSvgNode(v.svg, { width: v.width, height: v.height }, svgNodeName(run.job?.prompt || prompt), label, run.job?.place);
    if (!id) return;
    const past = useDoc.getState().past;
    set({ run: { ...run, status: 'applied', appliedHistoryId: past[past.length - 1]?.id, outcome: { kind: 'inserted', label, rootIds: [id], warnings: [], stats: run.outcome?.stats ?? { tokens: 0, tokensPerSecond: 0, attempts: 1 }, historyId: past[past.length - 1]?.id }, chosen: index ?? run.chosen } });
  },

  discard() {
    controller?.abort();
    set({ run: IDLE_RUN });
  },

  undoApplied() {
    const { run } = get();
    const past = useDoc.getState().past;
    if (run.appliedHistoryId != null && past[past.length - 1]?.id === run.appliedHistoryId) useDoc.getState().undo();
    // svg: go back to the variant picker, everything else back to idle
    if (run.job?.mode === 'svg' && run.variants.length) set({ run: { ...run, status: 'preview', appliedHistoryId: undefined } });
    else set({ run: IDLE_RUN });
  },
}));

const MODE_DESCRIPTION: Record<AIMode, string> = {
  page: 'a full page',
  section: 'a section',
  component: 'a component',
  edit: 'editing the selection',
  regenerate: 'regenerating the selection',
  animate: 'animating the selection',
  svg: 'an SVG / logo',
};

export function outcomeText(o: AIOutcome): string {
  switch (o.kind) {
    case 'inserted':
      return `Added “${o.label}” to the canvas`;
    case 'edited':
      return `Updated “${o.label}”`;
    case 'animated':
      return `Added ${o.count} animation${o.count === 1 ? '' : 's'}${o.names.length ? `: ${o.names.slice(0, 3).join(', ')}` : ''}`;
    case 'svg':
      return `${o.variants.length} variant${o.variants.length === 1 ? '' : 's'} ready — pick one to insert`;
    default:
      return 'Finished';
  }
}

// ─── Model resolution ────────────────────────────────────────────────────────

/** The model to use for a task: explicit choice if still installed, else the best recommendation. */
export function resolveModel(task: AITask): string | null {
  const { models, prefs, hardware } = useAI.getState();
  if (!models.length) return null;
  const has = (n?: string) => !!n && models.some((m) => m.name === n);
  if (prefs.single) {
    if (has(prefs.singleModel)) return prefs.singleModel!;
    return bestOverall(models, { hardware })?.name ?? null;
  }
  const chosen = prefs.tasks[task];
  if (has(chosen)) return chosen!;
  return bestModel(models, task, { hardware })?.name ?? null;
}

export function useResolvedModel(task: AITask): string | null {
  return useAI((s) => {
    void s.models;
    void s.prefs;
    void s.hardware;
    return resolveModel(task);
  });
}

export function rankedFor(task: AITask, wantVision = false) {
  return recommendModels(useAI.getState().models, task, { wantVision, hardware: useAI.getState().hardware });
}

export { DEFAULT_BASE_URL, TASKS };
export const aiApi = {
  get state() {
    return useAI.getState();
  },
};

/** Open the AI tab, optionally switching mode, and focus the prompt. */
export function openAI(mode?: UiMode) {
  useUI.getState().set({ rightTab: 'ai' });
  if (mode) useAI.getState().set({ mode });
  useAI.getState().focusPrompt();
}
