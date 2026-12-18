/**
 * Reconciliation (docs/settlement-policy.md §5): compares contract liabilities read at a finalized block with the
 * indexer's event-derived totals and emits discrepancies. Never hides a mismatch; never "fixes" anything onchain.
 */
import { createHash } from 'node:crypto';
import type { Hex, PublicClient } from 'viem';
import { splitOf } from '@omega/domain';
import {
  queryEvents,
  startJob,
  finishJob,
  redactError,
  tx,
  FeeCollector_ABI,
  RevenueRouter_ABI,
  BuybackReserve_ABI,
  BuybackExecutor_ABI,
  BurnVerifier_ABI,
  RewardDistributor_ABI,
  TeamTreasuryLedger_ABI,
  type Db,
  type EconomicsDeployment,
} from '@omega/indexer';

export const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as Hex;

export interface AssetLedger {
  received: bigint;
  refunded: bigint;
  settled: bigint;
  pending: bigint;
  routerCumulative: bigint;
  routerToBuyback: bigint;
  routerToRewards: bigint;
  routerToTeam: bigint;
  routerDust: bigint;
  reserveCredited: bigint;
  reserveReleased: bigint;
  distributorCredited: bigint;
  teamCredited: bigint;
  teamWithdrawn: bigint;
  executorSpent: bigint;
  epochs: Map<string, { funding: bigint; claimed: bigint; retainedOut: bigint }>;
  retained: bigint;
}

export interface ChainAssetState extends AssetLedger {
  collectorBalance: bigint;
  reserveAccounted: bigint;
  distributorAccounted: bigint;
  teamAccounted: bigint;
}

export interface GlobalState {
  executorLockPurchased: bigint;
  burnQueued: bigint;
  burnSupplyBurned: bigint;
  burnIrrecoverable: bigint;
}

export interface Discrepancy {
  id: string;
  check: string;
  severity: 'warning' | 'critical';
  asset: string | null;
  expected: string;
  actual: string;
}

const emptyLedger = (): AssetLedger => ({
  received: 0n,
  refunded: 0n,
  settled: 0n,
  pending: 0n,
  routerCumulative: 0n,
  routerToBuyback: 0n,
  routerToRewards: 0n,
  routerToTeam: 0n,
  routerDust: 0n,
  reserveCredited: 0n,
  reserveReleased: 0n,
  distributorCredited: 0n,
  teamCredited: 0n,
  teamWithdrawn: 0n,
  executorSpent: 0n,
  epochs: new Map(),
  retained: 0n,
});

/** Event-derived totals per asset, plus global buyback/burn totals. */
export function deriveIndexedTotals(db: Db, d: EconomicsDeployment, toBlock?: bigint): { assets: Map<string, AssetLedger>; global: GlobalState } {
  const assets = new Map<string, AssetLedger>();
  const L = (a: unknown) => {
    const k = String(a).toLowerCase();
    if (!assets.has(k)) assets.set(k, emptyLedger());
    return assets.get(k)!;
  };
  const global: GlobalState = { executorLockPurchased: 0n, burnQueued: 0n, burnSupplyBurned: 0n, burnIrrecoverable: 0n };
  const q = (contract: string, address: string | undefined) => (address ? queryEvents(db, { chainId: d.chainId, contract, address, ...(toBlock !== undefined ? { toBlock } : {}) }) : []);
  const c = d.contracts;
  for (const e of q('FeeCollector', c.FeeCollector)) {
    const a = e.args as Record<string, string>;
    if (e.name === 'FeeReceived') L(a.asset).received += BigInt(a.amount!);
    if (e.name === 'ReceiptRefunded') L(a.asset).refunded += BigInt(a.amount!);
    if (e.name === 'ReceiptSettled') L(a.asset).settled += BigInt(a.amount!);
  }
  for (const e of q('RevenueRouter', c.RevenueRouter)) {
    if (e.name !== 'SettlementExecuted') continue;
    const a = e.args as Record<string, string>;
    const l = L(a.asset);
    l.routerCumulative += BigInt(a.amount!);
    l.routerToBuyback += BigInt(a.toBuyback!);
    l.routerToRewards += BigInt(a.toRewards!);
    l.routerToTeam += BigInt(a.toTeam!);
    l.routerDust = BigInt(a.dustCarried!);
  }
  for (const e of q('BuybackReserve', c.BuybackReserve)) {
    const a = e.args as Record<string, string>;
    if (e.name === 'AllocationReceived') L(a.asset).reserveCredited += BigInt(a.amount!);
    if (e.name === 'ReserveReleased') L(a.asset).reserveReleased += BigInt(a.amount!);
  }
  for (const e of q('RewardDistributor', c.RewardDistributor)) {
    const a = e.args as Record<string, string>;
    const ep = (k: string, asset: string) => {
      const l = L(asset);
      if (!l.epochs.has(k)) l.epochs.set(k, { funding: 0n, claimed: 0n, retainedOut: 0n });
      return l.epochs.get(k)!;
    };
    if (e.name === 'AllocationReceived') L(a.asset).distributorCredited += BigInt(a.amount!);
    if (e.name === 'EpochFunded') ep(a.epoch!, a.asset!).funding += BigInt(a.amount!);
    if (e.name === 'Claimed') ep(a.epoch!, a.asset!).claimed += BigInt(a.amount!);
    if (e.name === 'RetainedZeroEligible' || e.name === 'UnclaimedExpired') {
      ep(a.epoch!, a.asset!).retainedOut += BigInt(a.amount!);
      L(a.asset).retained += BigInt(a.amount!);
    }
    if (e.name === 'RetainedReallocated') L(a.asset).retained -= BigInt(a.amount!);
  }
  for (const e of q('TeamTreasuryLedger', c.TeamTreasuryLedger)) {
    const a = e.args as Record<string, string>;
    if (e.name === 'AllocationReceived') L(a.asset).teamCredited += BigInt(a.amount!);
    if (e.name === 'TeamWithdrawal') L(a.asset).teamWithdrawn += BigInt(a.amount!);
  }
  for (const e of q('BuybackExecutor', c.BuybackExecutor)) {
    const a = e.args as Record<string, string>;
    if (e.name === 'LockPurchased') {
      L(a.assetIn).executorSpent += BigInt(a.amountIn!);
      global.executorLockPurchased += BigInt(a.lockOut!);
    }
  }
  for (const e of q('BurnVerifier', c.BurnVerifier)) {
    const a = e.args as Record<string, string>;
    if (e.name === 'BurnQueued') global.burnQueued += BigInt(a.amount!);
    if (e.name === 'LockBurned') {
      global.burnQueued -= BigInt(a.amount!);
      global.burnSupplyBurned += BigInt(a.amount!);
    }
    if (e.name === 'LockSentToIrrecoverableAddress') {
      global.burnQueued -= BigInt(a.amount!);
      global.burnIrrecoverable += BigInt(a.amount!);
    }
  }
  for (const l of assets.values()) l.pending = l.received - l.refunded - l.settled;
  return { assets, global };
}

const ERC20_BALANCE = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] }] as const;

/** Read contract views at `blockNumber` (read-only eth_call). */
export async function readChainState(
  client: PublicClient,
  d: EconomicsDeployment,
  assets: readonly string[],
  epochs: ReadonlyMap<string, readonly string[]>,
  blockNumber: bigint,
): Promise<{ assets: Map<string, ChainAssetState>; global: GlobalState }> {
  const c = d.contracts;
  const need = (k: keyof typeof c) => {
    const v = c[k];
    if (!v) throw new Error(`deployment missing ${k}`);
    return v as Hex;
  };
  const rc = <T>(address: Hex, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber }) as Promise<T>;
  // Deferred parts (BuybackExecutor, BurnVerifier: they need $LOCK) may not be deployed yet; the live 4663 deployment
  // has them at the zero address. A contract that does not exist has spent, bought and burned nothing: read 0.
  const opt = async (k: 'BuybackExecutor' | 'BurnVerifier', abi: readonly unknown[], functionName: string, args: unknown[] = []): Promise<bigint> => {
    const v = c[k];
    return v ? rc<bigint>(v as Hex, abi, functionName, args) : 0n;
  };
  const out = new Map<string, ChainAssetState>();
  for (const asset of assets) {
    const a = asset as Hex;
    const totals = await rc<{ received: bigint; refunded: bigint; settled: bigint; pending: bigint }>(need('FeeCollector'), FeeCollector_ABI, 'totals', [a]);
    const ledger = await rc<{ cumulativeSettled: bigint; toBuyback: bigint; toRewards: bigint; toTeam: bigint }>(need('RevenueRouter'), RevenueRouter_ABI, 'ledger', [a]);
    const collectorBalance =
      a === NATIVE ? await client.getBalance({ address: need('FeeCollector'), blockNumber }) : await rc<bigint>(a, ERC20_BALANCE, 'balanceOf', [need('FeeCollector')]);
    const ep = new Map<string, { funding: bigint; claimed: bigint; retainedOut: bigint }>();
    for (const e of epochs.get(asset) ?? []) {
      ep.set(e, {
        funding: await rc<bigint>(need('RewardDistributor'), RewardDistributor_ABI, 'funding', [BigInt(e), a]),
        claimed: await rc<bigint>(need('RewardDistributor'), RewardDistributor_ABI, 'claimed', [BigInt(e), a]),
        retainedOut: await rc<bigint>(need('RewardDistributor'), RewardDistributor_ABI, 'retainedOut', [BigInt(e), a]),
      });
    }
    out.set(asset, {
      received: totals.received,
      refunded: totals.refunded,
      settled: totals.settled,
      pending: totals.pending,
      collectorBalance,
      routerCumulative: ledger.cumulativeSettled,
      routerToBuyback: ledger.toBuyback,
      routerToRewards: ledger.toRewards,
      routerToTeam: ledger.toTeam,
      routerDust: await rc<bigint>(need('RevenueRouter'), RevenueRouter_ABI, 'dust', [a]),
      reserveCredited: await rc<bigint>(need('BuybackReserve'), BuybackReserve_ABI, 'totalCredited', [a]),
      reserveAccounted: await rc<bigint>(need('BuybackReserve'), BuybackReserve_ABI, 'accounted', [a]),
      reserveReleased: await rc<bigint>(need('BuybackReserve'), BuybackReserve_ABI, 'totalReleased', [a]),
      distributorCredited: await rc<bigint>(need('RewardDistributor'), RewardDistributor_ABI, 'totalCredited', [a]),
      distributorAccounted: await rc<bigint>(need('RewardDistributor'), RewardDistributor_ABI, 'accounted', [a]),
      retained: await rc<bigint>(need('RewardDistributor'), RewardDistributor_ABI, 'retained', [a]),
      teamCredited: await rc<bigint>(need('TeamTreasuryLedger'), TeamTreasuryLedger_ABI, 'totalCredited', [a]),
      teamAccounted: await rc<bigint>(need('TeamTreasuryLedger'), TeamTreasuryLedger_ABI, 'accounted', [a]),
      teamWithdrawn: await rc<bigint>(need('TeamTreasuryLedger'), TeamTreasuryLedger_ABI, 'totalWithdrawn', [a]),
      executorSpent: await opt('BuybackExecutor', BuybackExecutor_ABI, 'totalSpent', [a]),
      epochs: ep,
    });
  }
  const global: GlobalState = {
    executorLockPurchased: await opt('BuybackExecutor', BuybackExecutor_ABI, 'totalLockPurchased'),
    burnQueued: await opt('BurnVerifier', BurnVerifier_ABI, 'totalQueued'),
    burnSupplyBurned: await opt('BurnVerifier', BurnVerifier_ABI, 'totalSupplyBurned'),
    burnIrrecoverable: await opt('BurnVerifier', BurnVerifier_ABI, 'totalIrrecoverable'),
  };
  return { assets: out, global };
}

function did(check: string, asset: string | null, extra = ''): string {
  return createHash('sha256').update(`${check}|${asset ?? ''}|${extra}`).digest('hex').slice(0, 24);
}

/** Pure checks. Returns every failing check (empty array = reconciled). */
export function reconcile(
  chain: { assets: Map<string, ChainAssetState>; global: GlobalState },
  indexed: { assets: Map<string, AssetLedger>; global: GlobalState },
): Discrepancy[] {
  const out: Discrepancy[] = [];
  const fail = (check: string, severity: Discrepancy['severity'], asset: string | null, expected: bigint, actual: bigint, extra = '') => {
    if (expected !== actual) out.push({ id: did(check, asset, extra), check, severity, asset, expected: expected.toString(), actual: actual.toString() });
  };
  const allAssets = new Set([...chain.assets.keys(), ...indexed.assets.keys()]);
  for (const asset of [...allAssets].sort()) {
    const c = chain.assets.get(asset);
    const i = indexed.assets.get(asset) ?? emptyLedger();
    if (!c) {
      out.push({ id: did('asset_not_read', asset), check: 'asset_not_read', severity: 'warning', asset, expected: 'chain state read', actual: 'missing' });
      continue;
    }
    // 1. conservation
    fail('1_conservation', 'critical', asset, c.received - c.refunded, c.settled + c.pending);
    // 2. backing
    if (c.collectorBalance < c.pending) out.push({ id: did('2_backing', asset), check: '2_backing', severity: 'critical', asset, expected: `>= ${c.pending}`, actual: c.collectorBalance.toString() });
    // 3. router vs collector; buckets + dust == settled
    fail('3_router_settled', 'critical', asset, c.settled, c.routerCumulative);
    fail('3_buckets_plus_dust', 'critical', asset, c.settled, c.reserveCredited + c.distributorCredited + c.teamCredited + c.routerDust);
    // 4. exact floor shares
    const s = splitOf(c.routerCumulative);
    fail('4_share_buyback', 'critical', asset, s.hoodlock, c.reserveCredited);
    fail('4_share_rewards', 'critical', asset, s.lockers, c.distributorCredited);
    fail('4_share_team', 'critical', asset, s.team, c.teamCredited);
    // 5. reserve ledger and executor spend
    fail('5_reserve_ledger', 'critical', asset, c.reserveCredited, c.reserveAccounted + c.reserveReleased);
    fail('5_executor_spent', 'critical', asset, c.reserveReleased, c.executorSpent);
    // 7. per-epoch bounds and distributor sub-ledgers
    let open = 0n;
    for (const [e, v] of [...c.epochs].sort(([a], [b]) => Number(BigInt(a) - BigInt(b)))) {
      if (v.claimed + v.retainedOut > v.funding) out.push({ id: did('7_epoch_bound', asset, e), check: '7_epoch_bound', severity: 'critical', asset, expected: `claimed+retainedOut <= ${v.funding} (epoch ${e})`, actual: (v.claimed + v.retainedOut).toString() });
      open += v.funding - v.claimed - v.retainedOut;
    }
    fail('7_distributor_accounted', 'critical', asset, c.distributorAccounted, open + c.retained);
    // 8. team ledger
    fail('8_team_ledger', 'critical', asset, c.teamCredited, c.teamAccounted + c.teamWithdrawn);
    // 9. indexed vs chain
    const pairs: [string, bigint, bigint][] = [
      ['received', c.received, i.received],
      ['refunded', c.refunded, i.refunded],
      ['settled', c.settled, i.settled],
      ['router_cumulative', c.routerCumulative, i.routerCumulative],
      ['router_dust', c.routerDust, i.routerDust],
      ['reserve_credited', c.reserveCredited, i.reserveCredited],
      ['reserve_released', c.reserveReleased, i.reserveReleased],
      ['distributor_credited', c.distributorCredited, i.distributorCredited],
      ['team_credited', c.teamCredited, i.teamCredited],
      ['team_withdrawn', c.teamWithdrawn, i.teamWithdrawn],
      ['executor_spent', c.executorSpent, i.executorSpent],
      ['retained', c.retained, i.retained],
    ];
    for (const [k, chainV, idxV] of pairs) fail(`9_indexed_${k}`, 'warning', asset, chainV, idxV);
    for (const [e, v] of c.epochs) {
      const iv = i.epochs.get(e) ?? { funding: 0n, claimed: 0n, retainedOut: 0n };
      fail('9_indexed_epoch_funding', 'warning', asset, v.funding, iv.funding, e);
      fail('9_indexed_epoch_claimed', 'warning', asset, v.claimed, iv.claimed, e);
    }
  }
  // 6. purchased $LOCK == queued + burned + irrecoverable
  const g = chain.global;
  fail('6_lock_conservation', 'critical', null, g.executorLockPurchased, g.burnQueued + g.burnSupplyBurned + g.burnIrrecoverable);
  fail('9_indexed_lock_purchased', 'warning', null, g.executorLockPurchased, indexed.global.executorLockPurchased);
  fail('9_indexed_burned', 'warning', null, g.burnSupplyBurned, indexed.global.burnSupplyBurned);
  fail('9_indexed_burn_queued', 'warning', null, g.burnQueued, indexed.global.burnQueued);
  return out;
}

/** Persist: insert new discrepancies, mark previously open ones that now pass as resolved. */
export function recordDiscrepancies(db: Db, chainId: number, atBlock: bigint, found: readonly Discrepancy[]): { open: number; resolved: number } {
  return tx(db, () => {
    const now = new Date().toISOString();
    const ids = new Set(found.map((f) => f.id));
    const openRows = db.prepare('SELECT id FROM discrepancies WHERE chain_id = ? AND resolved = 0').all(chainId) as { id: string }[];
    let resolved = 0;
    for (const r of openRows) {
      if (!ids.has(r.id)) {
        db.prepare('UPDATE discrepancies SET resolved = 1 WHERE id = ?').run(r.id);
        resolved++;
      }
    }
    for (const f of found) {
      db.prepare(
        `INSERT INTO discrepancies (id, chain_id, check_name, severity, asset, expected, actual, at_block, detected_at, resolved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET expected = excluded.expected, actual = excluded.actual, at_block = excluded.at_block, resolved = 0`,
      ).run(f.id, chainId, f.check, f.severity, f.asset, f.expected, f.actual, Number(atBlock), now);
    }
    return { open: found.length, resolved };
  });
}

export async function runReconciliation(db: Db, client: PublicClient, d: EconomicsDeployment, blockNumber: bigint): Promise<Discrepancy[]> {
  const job = startJob(db, `settlement:reconcile:${d.chainId}`);
  try {
    const indexed = deriveIndexedTotals(db, d, blockNumber);
    const epochs = new Map<string, string[]>();
    for (const [asset, l] of indexed.assets) epochs.set(asset, [...l.epochs.keys()]);
    const chain = await readChainState(client, d, [...indexed.assets.keys()], epochs, blockNumber);
    const found = reconcile(chain, indexed);
    const r = recordDiscrepancies(db, d.chainId, blockNumber, found);
    finishJob(db, job, 'ok', { block: blockNumber, assets: indexed.assets.size, ...r });
    return found;
  } catch (e) {
    finishJob(db, job, 'error', undefined, redactError(e));
    throw e;
  }
}
