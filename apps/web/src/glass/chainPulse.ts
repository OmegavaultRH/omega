/**
 * Live chain heartbeat for the Omega Glass shell: the latest block of the selected environment's chain, read with
 * eth_blockNumber through the same read client every page uses. Polls only while the tab is visible, backs off on
 * errors, and never writes. Real data only: when the RPC does not answer, the ticker says so instead of guessing.
 */
import { createStore, useStore } from '../lib/store.ts';
import { readClient } from '../data/clients.ts';

export interface ChainPulse {
  chainId: number;
  status: 'idle' | 'live' | 'error';
  block?: bigint;
  /** When the current block number was first seen (ms). */
  seenAt?: number;
  /** Rolling average time between observed block changes (ms), when known. */
  intervalMs?: number;
  /** How many new blocks the last poll observed (for the tick animation). */
  advanced: number;
  /** Host that answered. */
  source?: string;
}

export const chainPulseStore = createStore<ChainPulse>({ chainId: 0, status: 'idle', advanced: 0 });

const POLL_MS = 4_000;
const ERROR_MS = 15_000;
let timer: ReturnType<typeof setTimeout> | undefined;
let running: number | null = null;
let gen = 0;

async function poll(chainId: number, g: number): Promise<void> {
  if (g !== gen) return;
  if (typeof document !== 'undefined' && document.hidden) {
    timer = setTimeout(() => void poll(chainId, g), POLL_MS);
    return;
  }
  let next = POLL_MS;
  try {
    const rc = readClient(chainId);
    const n = await rc.client.getBlockNumber({ cacheTime: 0 });
    if (g !== gen) return;
    const now = Date.now();
    chainPulseStore.set((p) => {
      if (p.chainId !== chainId) return { chainId, status: 'live', block: n, seenAt: now, advanced: 0, source: rc.provider };
      if (p.block === undefined || n <= p.block) return p.status === 'live' && p.block === n ? p : { ...p, status: 'live', block: p.block ?? n, seenAt: p.seenAt ?? now, source: rc.provider };
      const advanced = Number(n - p.block);
      const per = p.seenAt ? (now - p.seenAt) / Math.max(1, advanced) : undefined;
      const intervalMs = per === undefined ? p.intervalMs : p.intervalMs === undefined ? per : p.intervalMs * 0.6 + per * 0.4;
      return { chainId, status: 'live', block: n, seenAt: now, advanced, source: rc.provider, ...(intervalMs !== undefined ? { intervalMs } : {}) };
    });
  } catch {
    if (g !== gen) return;
    chainPulseStore.set((p) => (p.chainId === chainId ? { ...p, status: 'error', advanced: 0 } : { chainId, status: 'error', advanced: 0 }));
    next = ERROR_MS;
  }
  if (g === gen) timer = setTimeout(() => void poll(chainId, g), next);
}

/** Start (or retarget) the heartbeat. Returns a stop function. */
export function startChainPulse(chainId: number): () => void {
  if (running === chainId) return stop;
  stop();
  running = chainId;
  const g = ++gen;
  chainPulseStore.set({ chainId, status: 'idle', advanced: 0 });
  void poll(chainId, g);
  return stop;
}

function stop(): void {
  gen++;
  running = null;
  if (timer) clearTimeout(timer);
  timer = undefined;
}

export function useChainPulse(): ChainPulse {
  return useStore(chainPulseStore);
}
