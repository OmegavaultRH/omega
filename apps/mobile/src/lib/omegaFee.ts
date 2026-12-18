/**
 * "Omega fee" lines for mobile reviews (docs/economics/fees.md). On a chain where Omega's fee contracts are not deployed
 * nothing is charged and the line says so (with the starting rate). Where deployed (Robinhood Chain 4663), the rate is read LIVE from the fee table
 * (resolveOmegaFee, the same logic as the website and the extension); a failed read never falls back to a guessed rate.
 */
import { feeChargerFor, feeProduct, formatBps, omegaFeeLine, type FeeProductKey, type ResolvedOmegaFee } from '@omega/chain';

/** Text before the live table is known: "None yet. X% once live" when not deployed. */
export function mobileOmegaFeeText(product: FeeProductKey, amount: bigint, format: (v: bigint) => string, chainId = 4663): string {
  const bps = feeProduct(product).startingBps;
  const deployed = !!feeChargerFor(chainId, product);
  if (!deployed) return omegaFeeLine({ product, amount, bps, deployed: false }).text;
  return 'Reading the live Omega fee…';
}

export const FEE_READ_FAILED = "Couldn't read the live Omega fee, so nothing is shown as charged. Try again before you approve.";

/**
 * Text from a resolveOmegaFee result: `undefined` = still loading, `null` = the read failed (no guessing).
 * Deployed → live rate and amount; not deployed → "None yet. X% once Omega's fee contracts are live."
 */
export function liveOmegaFeeText(r: ResolvedOmegaFee | null | undefined, product: FeeProductKey, amount: bigint, format: (v: bigint) => string, chainId = 4663): string {
  if (r === undefined) return mobileOmegaFeeText(product, amount, format, chainId);
  if (r === null) return feeChargerFor(chainId, product) ? FEE_READ_FAILED : mobileOmegaFeeText(product, amount, format, chainId);
  const line = omegaFeeLine({ product, amount, bps: r.bps, deployed: r.deployed, format });
  return r.deployed && r.bps > 0 ? `${formatBps(r.bps)} (${format(line.fee)})` : line.text;
}
