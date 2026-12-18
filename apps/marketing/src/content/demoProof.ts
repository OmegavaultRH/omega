import { splitRevenue, ZERO_CARRY, type RevenueCarry } from '../lib/domain.ts';
import type { Dataset } from '../lib/api.ts';

/**
 * ISOLATED DEMO DATASET for the Proof Machine. Every number is made up; it exists only to show how the machine
 * prints when there is data. It is never mixed with live data, transaction hashes are null (no fake explorer links),
 * and every surface that shows it carries a DEMO stamp. The 40/50/10 split uses the real function.
 */
export function buildDemoDataset(): Dataset {
  const usdg = { assetId: 'demo:usdg', symbol: 'USDG', decimals: 6 };
  const weth = { assetId: 'demo:weth', symbol: 'WETH', decimals: 18 };
  const products = ['swap', 'swap', 'bridge', 'swap', 'privacy-pool-aggregate', 'swap'];
  const rawsU = [1_250_000n, 830_417n, 2_000_001n, 415_000n, 3_120_000n, 77_777n];
  let carry: RevenueCarry = ZERO_CARRY;
  const receipts: Dataset['receipts'] = [];
  let realized = 0n, h = 0n, l = 0n, t = 0n, dust = 0n;
  rawsU.forEach((raw, i) => {
    const s = splitRevenue(raw, carry); carry = s.carry;
    h += s.hoodlock; l += s.lockers; t += s.team; dust = s.dust; realized += raw;
    receipts.push({ receiptId: `demo-r-${String(i + 1).padStart(3, '0')}`, productId: products[i]!, chainId: 4663, asset: usdg, amount: raw, status: i < 5 ? 'settled' : 'received', block: String(1_284_000 + i * 311), blockTimestamp: null, txHash: null });
  });
  const pending = rawsU[5]!;
  const settledRaw = realized - pending;
  const sSettled = rawsU.slice(0, 5).reduce((c, r) => splitRevenue(r, c).carry, ZERO_CARRY as RevenueCarry);
  const ethRaw = 3_100_000_000_000_000n;
  const eSplit = splitRevenue(ethRaw);
  return {
    demo: true,
    freshness: null,
    summary: {
      provenance: { source: 'demo', chainId: 4663, fromBlock: '1284000', toBlock: '1285600', finalizedBlock: '1285600', generatedAt: 'demo' },
      byAsset: [
        { asset: usdg, received: realized, refunded: 0n, realized: settledRaw, pending, allocated: { hoodlock: sSettled.toHoodlock, lockers: sSettled.toLockers, team: sSettled.toTeam, dust: sSettled.cumulative - sSettled.toHoodlock - sSettled.toLockers - sSettled.toTeam },
          byProduct: [{ product: 'swap', amount: rawsU[0]! + rawsU[1]! + rawsU[3]! + rawsU[5]! }, { product: 'bridge', amount: rawsU[2]! }, { product: 'privacy-pool-aggregate', amount: rawsU[4]! }] },
        { asset: weth, received: ethRaw, refunded: 0n, realized: ethRaw, pending: 0n, allocated: { hoodlock: eSplit.hoodlock, lockers: eSplit.lockers, team: eSplit.team, dust: eSplit.dust }, byProduct: [{ product: 'swap', amount: ethRaw }] },
      ],
    },
    receipts: [...receipts, { receiptId: 'demo-r-007', productId: 'swap', chainId: 4663, asset: weth, amount: ethRaw, status: 'settled', block: '1285101', blockTimestamp: null, txHash: null }],
    allocations: [
      { settlementId: '1', asset: 'USDG', receiptCount: 5, amount: settledRaw, toBuyback: sSettled.toHoodlock, toRewards: sSettled.toLockers, toTeam: sSettled.toTeam, dustCarried: sSettled.cumulative - sSettled.toHoodlock - sSettled.toLockers - sSettled.toTeam, block: '1285400', txHash: null },
      { settlementId: '2', asset: 'WETH', receiptCount: 1, amount: ethRaw, toBuyback: eSplit.hoodlock, toRewards: eSplit.lockers, toTeam: eSplit.team, dustCarried: eSplit.dust, block: '1285410', txHash: null },
    ],
    buybacks: [
      { type: 'BuybackAttempted', amountIn: 2_000_000n, lockOut: null, txHash: null },
      { type: 'LockPurchased', amountIn: 2_000_000n, lockOut: 4_100_000_000_000_000_000n, txHash: null },
    ],
    burns: [{ type: 'Burned', kind: 'supply_reducing_burn', amount: 4_100_000_000_000_000_000n, txHash: null }],
    team: [{ type: 'TeamCredited', asset: 'USDG', amount: sSettled.toTeam, destination: 'demo destination (disclosed)', txHash: null }],
    epochs: [{ epoch: 1, status: 'computed', computed: { window: 'demo week 1 (UTC)', eligibleWeight: 'demo', root: 'demo root' }, onchainRoot: null, perAsset: [{ asset: 'USDG', allocated: sSettled.toLockers.toString(), claimed: '0' }] }],
  };
  void dust; void h; void l; void t;
}
