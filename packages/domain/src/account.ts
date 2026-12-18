/**
 * Account model (brief §08): distinguish original wallet balances, vault balances, private balances, liquidity
 * positions and reward liabilities without double counting.
 *
 * Rules enforced by `aggregateHoldings`:
 * 1. A (bucket, source, asset) triple appears at most once.
 * 2. A given on-chain holder address belongs to exactly one bucket (a vault contract address listed as a
 *    "wallet" too would count the same tokens twice).
 * 3. Holdings that are derived from another holding (e.g. LP underlying estimate of an LP token balance) are
 *    reported but never added into owned totals.
 * 4. Reward liabilities are amounts owed by a distributor, not owned balances: reported separately.
 * 5. Different assets are never summed.
 */

export const BALANCE_BUCKETS = ['wallet', 'vault', 'private', 'lp', 'reward_liability'] as const;
export type BalanceBucket = (typeof BALANCE_BUCKETS)[number];

export interface Holding {
  bucket: BalanceBucket;
  /** Address of the EOA / vault / LP holder, or an opaque local id for private balances (never a note id). */
  sourceId: string;
  assetId: string;
  raw: bigint;
  decimals: number;
  /** Block number or local scan checkpoint the value was observed at. */
  observedAt: { block?: bigint; at: number; provider: string };
  /** Set when the value is a view over another holding (e.g. underlying tokens of an LP position). */
  derivedFrom?: { bucket: BalanceBucket; sourceId: string; assetId: string };
}

export class DoubleCountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DoubleCountError';
  }
}

export interface AssetTotals {
  assetId: string;
  decimals: number;
  byBucket: Record<Exclude<BalanceBucket, 'reward_liability'>, bigint>;
  /** wallet + vault + private + lp (non-derived only). */
  owned: bigint;
  /** Claimable/pending rewards owed to the user; not part of `owned`. */
  rewardLiability: bigint;
  /** Derived (informational) values, excluded from `owned`. */
  derived: bigint;
}

const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

export function aggregateHoldings(holdings: readonly Holding[]): Map<string, AssetTotals> {
  const seen = new Set<string>();
  const addrBucket = new Map<string, BalanceBucket>();
  const out = new Map<string, AssetTotals>();
  for (const h of holdings) {
    if (h.raw < 0n) throw new DoubleCountError(`negative holding for ${h.assetId}`);
    const key = `${h.bucket}|${h.sourceId.toLowerCase()}|${h.assetId}`;
    if (seen.has(key)) throw new DoubleCountError(`duplicate holding ${key}`);
    seen.add(key);
    if (isAddress(h.sourceId) && h.bucket !== 'reward_liability' && !h.derivedFrom) {
      const a = h.sourceId.toLowerCase();
      const prev = addrBucket.get(a);
      if (prev !== undefined && prev !== h.bucket) {
        throw new DoubleCountError(`address ${a} appears in both ${prev} and ${h.bucket}`);
      }
      addrBucket.set(a, h.bucket);
    }
    let t = out.get(h.assetId);
    if (!t) {
      t = { assetId: h.assetId, decimals: h.decimals, byBucket: { wallet: 0n, vault: 0n, private: 0n, lp: 0n }, owned: 0n, rewardLiability: 0n, derived: 0n };
      out.set(h.assetId, t);
    } else if (t.decimals !== h.decimals) {
      throw new DoubleCountError(`decimals mismatch for ${h.assetId}`);
    }
    if (h.derivedFrom) {
      t.derived += h.raw;
    } else if (h.bucket === 'reward_liability') {
      t.rewardLiability += h.raw;
    } else {
      t.byBucket[h.bucket] += h.raw;
      t.owned += h.raw;
    }
  }
  return out;
}
