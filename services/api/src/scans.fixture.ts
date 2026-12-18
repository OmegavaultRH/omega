/**
 * Deterministic fixture for `scans.compat.test.ts`: economics events with the awkward cases the aggregate read
 * paths must keep (repeated receipt keys, settle and refund of one key, address(0) native assets, missing fields,
 * uint256-sized amounts, events on other chains, several epochs and assets in mixed order). The golden file
 * `scans.golden.json` was written by the pre-change data.ts (JS replay of every event) from this fixture.
 */
import { openDb, type Db } from '@omega/indexer';

export const FIXTURE_CHAIN = 31337;
/** Wall clock for the fixture: the 24h window covers the last third of the blocks. */
export const FIXTURE_NOW = '2026-12-15T12:00:00Z';
const NOW_S = Date.parse(FIXTURE_NOW) / 1000;

const a = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const h = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const ZERO = a(0);
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const USDC = a(0xd0);
const WETH = a(0xd1);
const BIG = '115792089237316195423570985008687907853269984665640564039457584007913129639935';

const CONTRACTS = [
  'FeeCollector', 'RevenueRouter', 'RewardDistributor', 'AssetRegistry', 'OmegaUniversalSwapAdapter', 'OmegaSwapFeeAdapter',
  'OmegaAcrossFeeWrapper', 'OmegaCanonicalWithdrawFeeWrapper', 'OmegaTransferFeeRouter', 'OmegaFeeSink', 'OmegaVaultFactory', 'OmegaVault',
] as const;

export function scansFixture(): Db {
  const db = openDb(':memory:');
  const head = 400;
  CONTRACTS.forEach((c, i) => {
    db.prepare('INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?, ?)').run(c, FIXTURE_CHAIN, a(0xc00 + i), c, 'economics', 1, 0);
    db.prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?, ?)').run(c, head, '0xhead', head, '2026-12-15T11:59:00Z', 'finalized_tag');
  });
  db.prepare('INSERT INTO blocks VALUES (?, ?, ?, ?, ?)').run(FIXTURE_CHAIN, head, '0xhead', '0xparent', NOW_S - 60);

  const ins = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  let n = 0;
  // Blocks 1..300 span the last 3 days: timestamp = NOW - (300 - block) * 864.
  const ev = (block: number, log: number, contract: string, name: string, args: Record<string, string>, chain = FIXTURE_CHAIN) =>
    ins.run(chain, `0xb${block}`, `0xt${n++}`, log, block, NOW_S - (300 - block) * 864, a(0xc00 + CONTRACTS.indexOf(contract as never)), contract, contract, name, JSON.stringify(args));

  // mulberry32: deterministic and well mixed in the low bits (a plain LCG modulo small m is not).
  let seed = 11;
  const rnd = (m: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % m);
  };
  db.exec('BEGIN');
  ev(1, 0, 'AssetRegistry', 'AssetListed', { asset: USDC, decimals: '6' });
  ev(1, 1, 'AssetRegistry', 'AssetListed', { asset: USDC, decimals: '9' }); // first listing wins
  const products = [h(0x5a9), h(0x5aa), h(0x5ab)];
  const assets = [USDC, WETH, NATIVE];
  for (let block = 2; block <= 300; block++) {
    for (let log = 0; log < 3; log++) {
      const k = rnd(20);
      const key = h(1 + rnd(60)); // keys repeat: received / settled / refunded in any order
      const asset = assets[rnd(3)]!;
      const amount = rnd(50) === 0 ? BIG.slice(0, 40 + rnd(30)) : String(1 + rnd(1_000_000));
      if (k < 6) ev(block, log, 'FeeCollector', 'FeeReceived', { key, productId: products[rnd(3)]!, receiptId: h(10_000 + n), asset, amount, blockNumber: String(block), timestamp: '0' });
      else if (k < 8) ev(block, log, 'FeeCollector', 'ReceiptSettled', { key, settlementId: String(block), asset, amount });
      else if (k < 9) ev(block, log, 'FeeCollector', 'ReceiptRefunded', { key, productId: products[rnd(3)]!, asset, amount, to: a(0x99) });
      else if (k < 10) ev(block, log, 'RevenueRouter', 'SettlementExecuted', { settlementId: String(block), asset, receiptCount: '2', amount, toBuyback: String(rnd(1e6)), toRewards: String(rnd(1e6)), toTeam: String(rnd(1e6)), dustCarried: String(rnd(10)) });
      else if (k < 13) {
        const name = ['EpochFunded', 'Claimed', 'RetainedZeroEligible', 'UnclaimedExpired'][rnd(4)]!;
        ev(block, log, 'RewardDistributor', name, { epoch: String(2900 + rnd(4)), asset: [USDC, WETH][rnd(2)]!, amount, account: a(0xa11ce) });
      } else if (k < 15) ev(block, log, 'OmegaUniversalSwapAdapter', 'UniversalSwapExecuted', rnd(5) === 0 ? { amountIn: '5' } : { feeToken: [ZERO, USDC, WETH][rnd(3)]!, feeAmount: amount });
      else if (k < 16) ev(block, log, 'OmegaSwapFeeAdapter', 'SwapExecuted', { tokenIn: [ZERO, USDC][rnd(2)]!, feeAmount: amount });
      else if (k < 18) ev(block, log, ['OmegaAcrossFeeWrapper', 'OmegaCanonicalWithdrawFeeWrapper', 'OmegaTransferFeeRouter'][rnd(3)]!, 'OmegaFeeTaken', { product: products[rnd(3)]!, asset: [ZERO, USDC, WETH][rnd(3)]!, fee: amount });
      else if (k < 19) ev(block, log, 'OmegaFeeSink', 'Flushed', { asset: [ZERO, USDC][rnd(2)]!, amount });
      else ev(block, log, 'OmegaVault', ['Deposited', 'Authorized', 'RecoveryFinalized'][rnd(3)]!, { vault: a(0xfa) });
    }
  }
  // Same contracts on another chain: never counted.
  ev(50, 0, 'FeeCollector', 'FeeReceived', { key: h(1), productId: products[0]!, receiptId: h(1), asset: USDC, amount: '7', blockNumber: '50', timestamp: '0' }, 4663);
  ev(50, 1, 'RewardDistributor', 'EpochFunded', { epoch: '2900', asset: USDC, amount: '7' }, 4663);
  db.exec('COMMIT');
  return db;
}

/** The read paths covered, by case name. `D` is a data.ts module (the current one, or the pre-change copy). */
export interface ScanReadPaths {
  revenueSummary(db: Db, chainId: number, period: 'all' | '24h' | '7d' | '30d', range?: { from?: number; to?: number }): unknown;
  receipts(db: Db, chainId: number, limit: number, after?: { block: bigint; logIndex: number }): { items: unknown[]; nextCursor: string | null };
  decodeCursor(c: string): { block: bigint; logIndex: number } | null;
  epochs(db: Db, chainId: number): unknown;
  activity(db: Db, chainId: number): unknown;
}

export function scanCases(D: ScanReadPaths, db: Db): Record<string, string> {
  const out: Record<string, string> = {};
  const c = FIXTURE_CHAIN;
  for (const p of ['all', '24h', '7d', '30d'] as const) out[`revenueSummary:${p}`] = JSON.stringify(D.revenueSummary(db, c, p));
  out['revenueSummary:range'] = JSON.stringify(D.revenueSummary(db, c, 'all', { from: NOW_S - 2 * 86_400, to: NOW_S - 86_400 }));
  out['revenueSummary:7d+from'] = JSON.stringify(D.revenueSummary(db, c, '7d', { from: NOW_S - 100_000 }));
  out['revenueSummary:otherChain'] = JSON.stringify(D.revenueSummary(db, 4663, 'all'));
  // Every page of receipts at limit 7, then the export-sized page.
  let cursor: string | null = null;
  for (let i = 0; i === 0 || cursor; i++) {
    const pg: { items: unknown[]; nextCursor: string | null } = D.receipts(db, c, 7, cursor ? D.decodeCursor(cursor)! : undefined);
    out[`receipts:page${i}`] = JSON.stringify(pg);
    cursor = pg.nextCursor;
  }
  out['receipts:export'] = JSON.stringify(D.receipts(db, c, 100_000));
  out['epochs'] = JSON.stringify(D.epochs(db, c));
  out['activity'] = JSON.stringify(D.activity(db, c));
  return out;
}
