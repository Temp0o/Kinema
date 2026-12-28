/**
 * Local AI helpers for the main process: start Ollama in the background and report the
 * hardware, so the renderer can choose a model this computer can actually run.
 * Nothing here takes a path or argument from the renderer.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LaunchPlan {
  file: string;
  args: string[];
}

/** How to start Ollama here, or null when it isn't installed. */
export function ollamaLaunchPlan(platform: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): LaunchPlan | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const pathDirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter((d) => p.isAbsolute(d));
  if (platform === 'win32') {
    const dirs = [env.LOCALAPPDATA && p.join(env.LOCALAPPDATA, 'Programs', 'Ollama'), env.ProgramFiles && p.join(env.ProgramFiles, 'Ollama'), ...pathDirs].filter((d): d is string => !!d);
    // The tray app applies the user's own Ollama settings (such as the models folder); a bare
    // `ollama serve` would not. These are the flags Ollama's CLI uses to start it quietly.
    for (const d of dirs) if (exists(p.join(d, 'ollama app.exe'))) return { file: p.join(d, 'ollama app.exe'), args: ['--hide', '--fast-startup'] };
    for (const d of dirs) if (exists(p.join(d, 'ollama.exe'))) return { file: p.join(d, 'ollama.exe'), args: ['serve'] };
    return null;
  }
  if (platform === 'darwin' && exists('/Applications/Ollama.app')) return { file: '/usr/bin/open', args: ['-j', '-a', '/Applications/Ollama.app', '--args', '--hide', '--fast-startup'] };
  for (const d of [...pathDirs, '/usr/local/bin', '/opt/homebrew/bin']) if (exists(p.join(d, 'ollama'))) return { file: p.join(d, 'ollama'), args: ['serve'] };
  return null;
}

export type StartResult = 'started' | 'not-installed' | 'failed';

/** Start Ollama detached: like opening it yourself, it keeps running after Kinema closes. */
export function startOllama(): Promise<StartResult> {
  const plan = ollamaLaunchPlan(process.platform, process.env, existsSync);
  if (!plan) return Promise.resolve('not-installed');
  return new Promise((resolve) => {
    try {
      // not our own folder: Windows can't replace a folder a running program works in, which would block updates
      const child = spawn(plan.file, plan.args, { cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve('failed'));
      child.once('spawn', () => {
        child.unref();
        resolve('started');
      });
    } catch {
      resolve('failed');
    }
  });
}

// ─── Hardware ───────────────────────────────────────────────────────────────

export interface HardwareInfo {
  ramBytes: number;
  /** memory a model can use on the GPU; undefined when it could not be detected */
  vramBytes?: number;
}

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? '' : String(out))));

/** `nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits` → bytes over all GPUs. */
export function parseNvidiaSmi(out: string): number | undefined {
  const mib = out.split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0);
  return mib.length ? mib.reduce((a, b) => a + b, 0) * 1024 * 1024 : undefined;
}

/** Largest adapter from `reg query … /v HardwareInformation.qwMemorySize` (AMD, Intel). */
export function parseAdapterMemory(out: string): number | undefined {
  const sizes = [...out.matchAll(/qwMemorySize\s+REG_\w+\s+0x([0-9a-f]+)/gi)].map((m) => parseInt(m[1], 16)).filter((n) => n > 0);
  return sizes.length ? Math.max(...sizes) : undefined;
}

let cached: Promise<HardwareInfo> | null = null;
export function hardwareInfo(): Promise<HardwareInfo> {
  cached ??= (async () => {
    const ramBytes = os.totalmem();
    // Apple silicon shares one pool; about two thirds of it is usable by the GPU
    if (process.platform === 'darwin') return { ramBytes, vramBytes: process.arch === 'arm64' ? Math.round(ramBytes * 0.67) : undefined };
    let vramBytes = parseNvidiaSmi(await run('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits']));
    if (!vramBytes && process.platform === 'win32')
      vramBytes = parseAdapterMemory(await run('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}', '/s', '/v', 'HardwareInformation.qwMemorySize']));
    return { ramBytes, vramBytes };
  })();
  return cached;
}
