/**
 * Resumable file download for updates on slow, unreliable connections (Electron-free).
 *
 * electron-updater restarts a download from zero after any network error, and abandons a
 * differential download for a full one. This one writes the new file strictly front to back into a
 * partial file, so after a dropped connection, a stall, a cancel or an app restart it continues at
 * the partial file's length. The result is only accepted when its sha512 matches.
 */
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';

/** The new file, in order: ranges copied from the old installer and ranges to download. */
export interface PlanOp {
  kind: 'copy' | 'download';
  /** copy: range in the old file; download: range in the new file. `end` is exclusive. */
  start: number;
  end: number;
}

export interface RangeResponse {
  /** Offset of the first byte in `body` (0 when the server ignored the range). */
  offset: number;
  body: AsyncIterable<Uint8Array>;
}
/** Opens bytes start..end-1 of the new file. Must reject, or fail `body`, when `signal` aborts. */
export type OpenRange = (start: number, end: number, signal: AbortSignal) => Promise<RangeResponse>;

export interface ResumableOptions {
  size: number;
  /** base64, from the release's update file. */
  sha512: string;
  plan: PlanOp[];
  partFile: string;
  oldFile?: string;
  openRange: OpenRange;
  signal: AbortSignal;
  onProgress?: (p: { received: number; total: number; retrying: boolean }) => void;
  /** Give up on a connection that delivers nothing for this long. */
  stallMs?: number;
  /** Waits between attempts; starts over whenever data arrives. Fails after the last one. */
  retryDelays?: number[];
}

/** About half an hour without a single byte before asking the user to try again. */
export const RETRY_DELAYS = [1, 2, 5, 10, 20, 30, ...Array<number>(28).fill(60)].map((s) => s * 1000);

export class UpdateDownloadError extends Error {
  constructor(
    readonly code: 'CHECKSUM' | 'NETWORK' | 'ABORTED' | 'PLAN',
    message: string,
  ) {
    super(message);
  }
}

/** Errors that a retry cannot fix (the file is gone, or the disk refuses the data). */
const isFatal = (e: unknown) => {
  const { status, syscall, code } = e as { status?: number; syscall?: string; code?: string };
  return status === 404 || status === 410 || status === 416 || syscall === 'write' || code === 'ENOSPC' || e instanceof UpdateDownloadError;
};

const throwIfAborted = (signal: AbortSignal) => {
  if (signal.aborted) throw new UpdateDownloadError('ABORTED', 'Download cancelled');
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done);
    if (signal.aborted) done();
  });
}

/** Run `attempt` until it succeeds, waiting between failures. `attempt` calls `alive` when it makes progress. */
export async function withRetries<T>(
  attempt: (signal: AbortSignal, alive: () => void) => Promise<T>,
  opts: { signal: AbortSignal; stallMs?: number; retryDelays?: number[]; onRetry?: () => void },
): Promise<T> {
  const delays = opts.retryDelays ?? RETRY_DELAYS;
  const stallMs = opts.stallMs ?? 45_000;
  let failures = 0;
  for (;;) {
    throwIfAborted(opts.signal);
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    opts.signal.addEventListener('abort', abort);
    let timer = setTimeout(abort, stallMs);
    const alive = () => {
      failures = 0;
      clearTimeout(timer);
      timer = setTimeout(abort, stallMs);
    };
    try {
      return await attempt(ctrl.signal, alive);
    } catch (e) {
      throwIfAborted(opts.signal);
      if (isFatal(e)) throw e;
      if (failures >= delays.length) throw new UpdateDownloadError('NETWORK', `No connection: ${(e as Error)?.message ?? e}`);
      opts.onRetry?.();
      await sleep(delays[failures++], opts.signal);
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', abort);
    }
  }
}

export function planDownloadSize(plan: PlanOp[]): number {
  return plan.reduce((n, op) => (op.kind === 'download' ? n + op.end - op.start : n), 0);
}

function checkPlan(plan: PlanOp[], size: number) {
  let pos = 0;
  for (const op of plan) {
    if (!(op.end > op.start) || op.start < 0 || (op.kind === 'download' && op.start !== pos)) throw new UpdateDownloadError('PLAN', 'Inconsistent download plan');
    pos += op.end - op.start;
  }
  if (pos !== size) throw new UpdateDownloadError('PLAN', 'Download plan does not match the file size');
}

async function sha512Of(file: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
  return hash.digest('base64');
}

/** Completes `partFile` and verifies it. On a checksum mismatch the partial file is deleted. */
export async function downloadResumable(o: ResumableOptions): Promise<void> {
  checkPlan(o.plan, o.size);
  const total = planDownloadSize(o.plan);
  const out = await fs.open(o.partFile, 'a');
  let old: fs.FileHandle | null = null;
  try {
    let at = (await out.stat()).size;
    if (at > o.size) {
      await out.truncate(0);
      at = 0;
    }
    let received = 0;
    let unsynced = 0;
    const write = async (data: Uint8Array) => {
      // 'a' always appends, so the file length is the resume position even after a crash.
      for (let n = 0; n < data.length; ) n += (await out.write(data, n)).bytesWritten;
      at += data.length;
      unsynced += data.length;
      if (unsynced > 4 << 20) {
        unsynced = 0;
        await out.datasync();
      }
    };

    let pos = 0; // start of the current op in the new file
    for (const op of o.plan) {
      const opEnd = pos + op.end - op.start;
      if (op.kind === 'download') received += Math.max(0, Math.min(at, opEnd) - pos);
      if (at < opEnd && op.kind === 'copy') {
        old ??= await fs.open(o.oldFile!, 'r');
        const buf = Buffer.allocUnsafe(1 << 20);
        while (at < opEnd) {
          throwIfAborted(o.signal);
          const { bytesRead } = await old.read(buf, 0, Math.min(buf.length, opEnd - at), op.start + at - pos);
          if (!bytesRead) throw new UpdateDownloadError('PLAN', 'The previous installer is shorter than expected');
          await write(buf.subarray(0, bytesRead));
        }
      } else if (at < opEnd) {
        o.onProgress?.({ received, total, retrying: false });
        await withRetries(
          async (signal, alive) => {
            const res = await o.openRange(at, opEnd, signal);
            if (res.offset > at) throw new Error('Server returned the wrong range');
            let skip = at - res.offset;
            for await (const chunk of res.body) {
              const data = chunk.subarray(Math.min(skip, chunk.length), Math.min(chunk.length, skip + opEnd - at));
              skip = Math.max(0, skip - chunk.length);
              alive();
              if (!data.length) {
                if (at >= opEnd) break;
                continue;
              }
              await write(data);
              received += data.length;
              o.onProgress?.({ received, total, retrying: false });
            }
            if (at < opEnd) throw new Error('Connection closed early');
          },
          { signal: o.signal, stallMs: o.stallMs, retryDelays: o.retryDelays, onRetry: () => o.onProgress?.({ received, total, retrying: true }) },
        );
      }
      pos = opEnd;
    }
    await out.datasync();
  } finally {
    await old?.close().catch(() => {});
    await out.close().catch(() => {});
  }
  if ((await sha512Of(o.partFile)) !== o.sha512) {
    await fs.rm(o.partFile, { force: true });
    throw new UpdateDownloadError('CHECKSUM', 'sha512 mismatch');
  }
}
