import { describe, expect, it } from 'vitest';
import { ollamaLaunchPlan, parseAdapterMemory, parseNvidiaSmi } from '../../electron/localAi';
import { bestModel, pullSuggestions, recommendModels, type Hardware, type ModelInfo } from '@/core/ai/recommend';

const GB = 1024 ** 3;
const pc = (vram: number | undefined, ram: number): Hardware => ({ ramBytes: ram * GB, vramBytes: vram && vram * GB });
const INSTALLED: ModelInfo[] = [
  { name: 'qwen3.5:4b', size: 3.3e9, parameterSize: '4B' },
  { name: 'qwen3.5:9b', size: 6.6e9, parameterSize: '9B' },
  { name: 'qwen3.8:27b', size: 18e9, parameterSize: '27B' },
  { name: 'qwen4:35b-a3b', size: 37e9, parameterSize: '35B' },
];
const pick = (hw: Hardware) => bestModel(INSTALLED, 'ui', { hardware: hw })?.name;

describe('best model for this computer', () => {
  it('uses the biggest model that fits the GPU, not a fixed favourite', () => {
    expect(pick(pc(24, 64))).toBe('qwen3.8:27b');
    expect(pick(pc(48, 128))).toBe('qwen4:35b-a3b');
    expect(pick(pc(12, 32))).toBe('qwen3.5:9b');
  });
  it('chooses a smaller one on a laptop, and never one that cannot load', () => {
    expect(pick(pc(8, 16))).toBe('qwen3.5:9b');
    expect(pick(pc(undefined, 8))).toBe('qwen3.5:4b');
    const ranked = recommendModels(INSTALLED, 'ui', { hardware: pc(8, 16) });
    expect(ranked.find((r) => r.name === 'qwen3.8:27b')).toMatchObject({ suitable: false, reason: expect.stringContaining('too big') });
  });
  it('only suggests downloads this computer can run', () => {
    expect(pullSuggestions([], undefined, pc(24, 64))[0].model).toMatch(/27b|30b/);
    const small = pullSuggestions([], undefined, pc(undefined, 8)).map((s) => s.model);
    expect(small).toEqual(['qwen3.5:4b']);
  });
});

describe('hardware parsing', () => {
  it('adds up NVIDIA GPUs and ignores noise', () => {
    expect(parseNvidiaSmi('24564\r\n8192\r\n')).toBe((24564 + 8192) * 1024 * 1024);
    expect(parseNvidiaSmi('No devices were found')).toBeUndefined();
  });
  it('reads the largest adapter from the registry', () => {
    const line = (hex: string) => `    HardwareInformation.qwMemorySize    REG_QWORD    0x${hex}\r\n`;
    expect(parseAdapterMemory(line('20000000') + line('400000000'))).toBe(16 * GB);
    expect(parseAdapterMemory('')).toBeUndefined();
  });
});

describe('starting Ollama', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', Path: 'D:\\tools\\ollama;.;relative' };
  it('prefers the tray app, which keeps the user\'s settings', () => {
    const app = 'C:\\Users\\me\\AppData\\Local\\Programs\\Ollama\\ollama app.exe';
    expect(ollamaLaunchPlan('win32', env, (p) => p === app)).toEqual({ file: app, args: ['--hide', '--fast-startup'] });
  });
  it('finds custom installs on PATH and reports a missing one', () => {
    expect(ollamaLaunchPlan('win32', env, (p) => p === 'D:\\tools\\ollama\\ollama.exe')).toEqual({ file: 'D:\\tools\\ollama\\ollama.exe', args: ['serve'] });
    expect(ollamaLaunchPlan('win32', env, () => false)).toBeNull();
  });
});
