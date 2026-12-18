/**
 * Proportional allocation with exact bigint math (reward-policy item 15):
 *   amount_i = floor(funding × weight_i / totalWeight)
 *   dust     = funding − Σ amount_i   (0 ≤ dust < number of recipients) — stays in the epoch, never re-assigned.
 * Recipients are processed in ascending address order; leaves with amount 0 are omitted (the contract rejects
 * zero claims). Zero total weight → no leaves; the whole funding is "retained pending policy" (item 11).
 */
export interface Allocation {
  asset: string;
  funding: bigint;
  totalWeight: bigint;
  shares: { account: string; weight: bigint; amount: bigint }[];
  distributed: bigint;
  dust: bigint;
  /** True when totalWeight == 0: funding is retained by the distributor (retainZeroEligible), never sent to the team. */
  retained: boolean;
}

export function allocate(asset: string, funding: bigint, weights: ReadonlyMap<string, bigint>): Allocation {
  if (funding < 0n) throw new Error('negative funding');
  const accounts = [...weights.entries()].filter(([, w]) => w > 0n).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let total = 0n;
  for (const [, w] of accounts) total += w;
  if (total === 0n) return { asset, funding, totalWeight: 0n, shares: [], distributed: 0n, dust: 0n, retained: true };
  const shares = accounts.map(([account, weight]) => ({ account, weight, amount: (funding * weight) / total }));
  const distributed = shares.reduce((s, x) => s + x.amount, 0n);
  return { asset, funding, totalWeight: total, shares: shares.filter((x) => x.amount > 0n), distributed, dust: funding - distributed, retained: false };
}
