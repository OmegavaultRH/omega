/** Runs one ceremony job in a fresh worker and terminates it afterwards (the secret dies with the worker). */
import type { CeremonyJob, CeremonyMsg } from '../workers/ceremony.worker.ts';

export type { CeremonyJob, CeremonyMsg };
type Done = Extract<CeremonyMsg, { t: 'contributed' | 'verified' }>;

export interface RunningJob {
  promise: Promise<Done>;
  cancel(): void;
}

/** Threads to use: the machine's cores, capped (each thread holds its own copy of the curve's wasm memory). */
export function defaultThreads(): number {
  const n = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(8, n));
}

export function runCeremonyJob(job: CeremonyJob, onProgress: (m: Extract<CeremonyMsg, { t: 'progress' }>) => void): RunningJob {
  const w = new Worker(new URL('../workers/ceremony.worker.ts', import.meta.url), { type: 'module', name: `ceremony-${job.op}` });
  let settle: { resolve: (d: Done) => void; reject: (e: Error) => void } | null = null;
  const promise = new Promise<Done>((resolve, reject) => {
    settle = { resolve, reject };
  });
  const end = () => w.terminate();
  w.onmessage = (ev: MessageEvent<CeremonyMsg>) => {
    const m = ev.data;
    if (m.t === 'progress') return onProgress(m);
    end();
    if (m.t === 'error') settle?.reject(new Error(m.message));
    else settle?.resolve(m);
  };
  w.onerror = (ev) => {
    end();
    settle?.reject(new Error(ev.message || 'The ceremony worker stopped (out of memory or blocked).'));
  };
  // Copied, not transferred: the page keeps the input keys for the optional local check afterwards.
  w.postMessage(job);
  return {
    promise,
    cancel() {
      end();
      settle?.reject(new Error('Stopped. Nothing was kept: start again to make a new contribution.'));
    },
  };
}
