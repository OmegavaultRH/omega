/** Live Omega fee rate for a product (resolveOmegaFee on Robinhood Chain), for review screens. */
import { feeChargerFor, resolveOmegaFee, type FeeProductKey, type ResolvedOmegaFee } from '@omega/chain';
import { readClientFor, useLoad } from './reads';
import { liveOmegaFeeText } from '../lib/omegaFee';

/** undefined = loading, null = read failed (the screen says so; no rate is guessed). No read before deployment. */
export function useOmegaFee(product: FeeProductKey, chainId = 4663): ResolvedOmegaFee | null | undefined {
  const deployed = !!feeChargerFor(chainId, product);
  const [r] = useLoad(deployed ? `omega-fee-${chainId}-${product}` : null, () => resolveOmegaFee(readClientFor(chainId), product));
  if (!deployed) return undefined;
  return r.status === 'ok' ? r.data : r.status === 'error' ? null : undefined;
}

export function useOmegaFeeText(product: FeeProductKey, amount: bigint | undefined, format: (v: bigint) => string): string {
  const r = useOmegaFee(product);
  return liveOmegaFeeText(r, product, amount ?? 0n, format);
}
