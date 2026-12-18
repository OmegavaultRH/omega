/**
 * Simulation envelope: wraps a @omega/chain SimulationResult with freshness and provenance, and never
 * fabricates outcomes. "not_run" is a first-class state.
 */
import type { SimulationResult } from '@omega/chain';

export type SimulationEnvelope =
  | { status: 'not_run'; reason: string; limitations: readonly string[] }
  | {
      status: 'success' | 'reverted' | 'rpc_error' | 'wrong_chain';
      chainId: number;
      blockNumber: bigint;
      blockHash?: `0x${string}`;
      provider: string;
      observedAt: number;
      ageMs: number;
      stale: boolean;
      revertReason?: string;
      errorMessage?: string;
      gasEstimate?: bigint;
      /** eth_call cannot produce asset changes; always null unless a reviewed simulator is added. */
      assetChanges: null;
      limitations: readonly string[];
      /** Request the simulation actually ran (compare against the tx being signed). */
      request: SimulationResult['request'];
    };

export const DEFAULT_MAX_SIMULATION_AGE_MS = 30_000;

export function envelopeSimulation(r: SimulationResult | undefined, now: number, opts: { maxAgeMs?: number; blockHash?: `0x${string}` } = {}): SimulationEnvelope {
  if (!r) return { status: 'not_run', reason: 'No simulation was run.', limitations: ['Without simulation, effects are inferred from decoding only.'] };
  const ageMs = Math.max(0, now - r.observedAt);
  return {
    status: r.status,
    chainId: r.chainId,
    blockNumber: r.blockNumber,
    ...(opts.blockHash ? { blockHash: opts.blockHash } : {}),
    provider: r.provider,
    observedAt: r.observedAt,
    ageMs,
    stale: ageMs > (opts.maxAgeMs ?? DEFAULT_MAX_SIMULATION_AGE_MS),
    ...(r.revertReason !== undefined ? { revertReason: r.revertReason } : {}),
    ...(r.errorMessage !== undefined ? { errorMessage: r.errorMessage } : {}),
    ...(r.gasEstimate !== undefined ? { gasEstimate: r.gasEstimate } : {}),
    assetChanges: null,
    limitations: r.limitations,
    request: r.request,
  };
}

/**
 * Cross-provider comparison to detect a compromised or broken RPC: same block, same request, different
 * outcome → the result cannot be trusted.
 */
export function simulationsDisagree(a: SimulationResult, b: SimulationResult): boolean {
  if (a.chainId !== b.chainId || a.blockNumber !== b.blockNumber || a.request.dataHash !== b.request.dataHash) return false;
  if (a.status === 'rpc_error' || b.status === 'rpc_error') return false;
  return a.status !== b.status || (a.returnData ?? '') !== (b.returnData ?? '');
}
