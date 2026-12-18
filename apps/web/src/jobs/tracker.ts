/**
 * Read-only status tracker for submitted jobs. Never re-sends anything.
 *
 * Two moments matter, and they are far apart on Robinhood Chain (an Arbitrum Orbit chain, ~0.1 s blocks):
 *  - INCLUDED (`confirming`): the receipt exists and says success. This is what the user waits for: the swap or
 *    transfer happened, balances changed. It arrives within a second or two, so the tracker polls every second
 *    while anything is `submitted`.
 *  - FINALIZED (`finalized`): the block is at or below the chain's `finalized` tag, i.e. settled on Ethereum. On
 *    Robinhood Chain that tag lags 15–25 minutes and moves in jumps (observed 2026-12-16: a successful swap at block
 *    139,161,297 was still above `finalized` 8 minutes later). Waiting for it before saying "confirmed" left the
 *    founder's swap on "Sent, but not confirmed yet" for many minutes; it is now only a quiet extra stamp.
 */
import { POST_SUBMISSION_STATES, TERMINAL_STATES } from '@omega/domain';
import type { Hex } from 'viem';
import type { JobStore } from './jobStore.ts';
import { readClient } from '../data/clients.ts';

export type FinalityFn = (chainId: number, hash: Hex) => Promise<{ status: 'pending' | 'soft' | 'safe' | 'finalized' | 'not_found'; blockNumber?: bigint; reverted?: boolean }>;

/**
 * Receipt first (one call). Only for a mined transaction is the `finalized` block read, once per chain per pass.
 * `getTransaction` is not asked: "pending" and "not found yet" lead to the same thing (look again next pass).
 */
export function receiptFinality(o: { finality?: boolean } = {}): FinalityFn {
  const finalized = new Map<number, Promise<bigint | null>>();
  return async (chainId, hash) => {
    const rc = readClient(chainId);
    const receipt = await rc.client.getTransactionReceipt({ hash }).catch((e: unknown) => {
      if ((e as { name?: string }).name === 'TransactionReceiptNotFoundError') return null;
      throw e;
    });
    if (!receipt) return { status: 'pending' };
    const reverted = receipt.status === 'reverted';
    // Fast passes (waiting for receipts) skip the finality read: it must never delay "confirmed".
    if (o.finality === false) return { status: 'soft', blockNumber: receipt.blockNumber, reverted };
    let f = finalized.get(chainId);
    if (!f) {
      f = rc.client.getBlock({ blockTag: 'finalized' }).then((b) => b.number, () => null);
      finalized.set(chainId, f);
    }
    const fin = await f;
    return { status: fin !== null && receipt.blockNumber <= fin ? 'finalized' : 'soft', blockNumber: receipt.blockNumber, reverted };
  };
}

export interface TrackResult {
  /** Jobs whose transaction was mined successfully in this pass (now `confirming`, shown as "Confirmed"). */
  included: string[];
  /** Jobs whose block reached the finalized tag in this pass. */
  finalized: string[];
  /** Jobs whose transaction reverted in this pass. */
  reverted: string[];
}

const watched = (jobs: JobStore) => jobs.list().filter(({ job }) => job.flow === 'single' && POST_SUBMISSION_STATES.has(job.state) && !TERMINAL_STATES.has(job.state) && !!job.txHash);

/** One polling pass over every job that is sent but not final. */
export async function trackPass(jobs: JobStore, finality: FinalityFn = receiptFinality(), now: () => number = Date.now, o: { onlySubmitted?: boolean } = {}): Promise<TrackResult> {
  const out: TrackResult = { included: [], finalized: [], reverted: [] };
  await Promise.all(
    watched(jobs).filter(({ job }) => !o.onlySubmitted || job.state === 'submitted').map(async ({ job }) => {
      let f;
      try {
        f = await finality(job.material.chainId, job.txHash as Hex);
      } catch {
        return; // network trouble: keep state, try later
      }
      if (f.status === 'pending' || f.status === 'not_found' || f.blockNumber === undefined) return;
      if (f.reverted) {
        if (jobs.dispatch(job.id, { type: 'REVERTED', message: 'The transaction failed on chain (reverted). Nothing was swapped or sent; only the network fee was used.' }, now()).ok) out.reverted.push(job.id);
        return;
      }
      if (job.state === 'submitted' && jobs.dispatch(job.id, { type: 'INCLUDED', block: f.blockNumber }, now()).ok) out.included.push(job.id);
      if (f.status === 'finalized' && jobs.dispatch(job.id, { type: 'FINALIZED', block: f.blockNumber }, now()).ok) out.finalized.push(job.id);
    }),
  );
  return out;
}

/** One polling pass. Returns ids that reached `finalized` in this pass. */
export async function trackOnce(jobs: JobStore, finality: FinalityFn = receiptFinality(), now: () => number = Date.now): Promise<string[]> {
  return (await trackPass(jobs, finality, now)).finalized;
}

/** Poll every `fastMs` while a job waits for its receipt, every `slowMs` while jobs only wait for finality. */
export function pollDelay(jobs: JobStore, fastMs = 1_000, slowMs = 15_000): number | null {
  const w = watched(jobs);
  if (!w.length) return null;
  return w.some(({ job }) => job.state === 'submitted') ? fastMs : slowMs;
}

/**
 * Background tracker. Wakes immediately when a job is submitted (job store change) or the tab becomes visible,
 * polls fast while a receipt is awaited and slowly while only finality is awaited, and sleeps when nothing is open.
 */
export function startTracker(jobs: JobStore, on: (r: TrackResult) => void, o: { fastMs?: number; slowMs?: number } = {}): () => void {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSubmitted = '';
  let lastFull = 0;
  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    const d = pollDelay(jobs, o.fastMs, o.slowMs);
    if (d !== null) timer = setTimeout(() => void tick(), d);
  };
  let finalRunning = false;
  const tick = async () => {
    if (stopped) return;
    if (running) return;
    if (typeof document !== 'undefined' && document.hidden) return schedule();
    running = true;
    try {
      // Receipts of transactions still waiting: every pass (about once a second while any is waiting).
      const r = await trackPass(jobs, receiptFinality({ finality: false }), Date.now, { onlySubmitted: true });
      if (r.included.length || r.reverted.length) on({ ...r, finalized: [] });
      // The slow finality read runs on its own, every `slowMs`, and never holds up the receipt polling.
      if (!finalRunning && Date.now() - lastFull >= (o.slowMs ?? 15_000)) {
        lastFull = Date.now();
        finalRunning = true;
        void trackPass(jobs, receiptFinality({ finality: true }))
          .then((f) => {
            if (!stopped && (f.included.length || f.finalized.length || f.reverted.length)) on(f);
          })
          .catch(() => undefined)
          .finally(() => {
            finalRunning = false;
          });
      }
    } finally {
      running = false;
      schedule();
    }
  };
  const unsub = jobs.store.subscribe(() => {
    const sig = watched(jobs)
      .filter(({ job }) => job.state === 'submitted')
      .map(({ job }) => job.id)
      .join();
    if (sig !== lastSubmitted) {
      lastSubmitted = sig;
      if (sig) void tick();
      else if (!running) schedule();
    }
  });
  const onVisible = () => {
    if (typeof document !== 'undefined' && !document.hidden) void tick();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    unsub();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
  };
}
