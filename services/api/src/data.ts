/**
 * Read models for the public API. Every number comes from indexed chain events or settlement snapshots in
 * SQLite. Empty data → empty arrays; there is no sample data path. Amounts are decimal strings (raw base units);
 * amounts of different assets are never summed.
 */
import { HOODLOCK_DEPLOYMENTS, OMEGA_DEPLOYMENTS, ZERO_ADDRESS, getChain } from '@omega/chain';
import { FEE_SCHEDULE, FEE_NOTICE_HOURS, FREE_PRODUCTS } from '@omega/domain/fees';
import { keccak256, toHex } from 'viem';
import { queryEvents, sourceHeads, eventCounts, reorgCount, DEPLOYMENT_KEY_CONTRACTS, type Db, type StoredEvent } from '@omega/indexer';
import { listSnapshots, parseSnapshot, type Snapshot } from '@omega/settlement';
import { omegaToken, splitOf } from '@omega/domain';

/** Flips at launch (OMEGA_TOKEN[4663] set in @omega/domain). */
export function hoodlockRewardsNote(): string {
  return omegaToken() ? 'Only $OMEGA locks can earn rewards, once weekly rewards start.' : '$OMEGA has not launched yet, so no lock here earns rewards.';
}

export const API_VERSION = '1' as const;
export const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

const KNOWN_ASSETS: Record<string, { symbol: string; decimals: number }> = {
  [`4663:${NATIVE}`]: { symbol: 'ETH', decimals: 18 },
  [`31337:${NATIVE}`]: { symbol: 'ETH', decimals: 18 },
  '4663:0x5fc5360d0400a0fd4f2af552add042d716f1d168': { symbol: 'USDG', decimals: 6 },
  '4663:0x0bd7d308f8e1639fab988df18a8011f41eacad73': { symbol: 'WETH', decimals: 18 },
};

export interface AssetMeta {
  assetId: string;
  address: string;
  symbol: string;
  decimals: number | null;
}

/** Decimals from AssetRegistry.AssetListed, first listing wins. One query per call site, not per row. */
export function listedDecimals(db: Db, chainId: number): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of queryEvents<{ asset: string; decimals: string }>(db, { chainId, contract: 'AssetRegistry', names: ['AssetListed'] })) if (!m.has(e.args.asset)) m.set(e.args.asset, Number(e.args.decimals));
  return m;
}

// Per-call memo: list endpoints and exports resolve thousands of rows; re-querying AssetRegistry per row blocked
// the event loop for seconds (red-team API-10). Keyed by db+chain, valid for one synchronous handler run.
let memo: { db: Db; chainId: number; listed: Map<string, number> } | null = null;
function listedFor(db: Db, chainId: number): Map<string, number> {
  if (!memo || memo.db !== db || memo.chainId !== chainId) {
    memo = { db, chainId, listed: listedDecimals(db, chainId) };
    queueMicrotask(() => (memo = null));
  }
  return memo.listed;
}

export function assetMeta(db: Db, chainId: number, address: string): AssetMeta {
  const a = address.toLowerCase();
  const known = KNOWN_ASSETS[`${chainId}:${a}`];
  // AssetRegistry.AssetListed carries decimals; symbol is never taken from chain data (no free text reaches clients).
  const listed = listedFor(db, chainId).get(a);
  return {
    assetId: `${chainId}:${a}`,
    address: a,
    symbol: known?.symbol ?? 'UNVERIFIED',
    decimals: listed !== undefined ? listed : (known?.decimals ?? null),
  };
}

export interface Freshness {
  chainId: number;
  indexedTo: string | null;
  finalizedBlock: string | null;
  lagBlocks: string | null;
  lastUpdated: string | null;
  ageSeconds: number | null;
  reorgsHandled: number;
}

export function freshness(db: Db, chainId: number, now = Date.now()): Freshness {
  const srcs = sourceHeads(db).filter((s) => s.chainId === chainId);
  if (!srcs.length) return { chainId, indexedTo: null, finalizedBlock: null, lagBlocks: null, lastUpdated: null, ageSeconds: null, reorgsHandled: reorgCount(db, chainId) };
  const minCp = srcs.reduce((m, s) => (s.checkpointBlock < m ? s.checkpointBlock : m), srcs[0]!.checkpointBlock);
  const head = srcs.reduce<bigint | null>((m, s) => (s.headBlock !== null && (m === null || s.headBlock > m) ? s.headBlock : m), null);
  const last = srcs.map((s) => s.updatedAt).sort().pop() ?? null;
  return {
    chainId,
    indexedTo: minCp.toString(),
    finalizedBlock: head?.toString() ?? null,
    lagBlocks: head !== null ? (head > minCp ? head - minCp : 0n).toString() : null,
    lastUpdated: last,
    ageSeconds: last ? Math.max(0, Math.round((now - Date.parse(last)) / 1000)) : null,
    reorgsHandled: reorgCount(db, chainId),
  };
}

export function provenance(db: Db, chainId: number, contracts: string[]) {
  const srcs = sourceHeads(db).filter((s) => s.chainId === chainId && contracts.includes(s.contract));
  const f = freshness(db, chainId);
  return {
    source: 'onchain' as const,
    chainId,
    fromBlock: srcs.length ? srcs.reduce((m, s) => (s.startBlock < m ? s.startBlock : m), srcs[0]!.startBlock).toString() : '0',
    toBlock: srcs.length ? srcs.reduce((m, s) => (s.checkpointBlock < m ? s.checkpointBlock : m), srcs[0]!.checkpointBlock).toString() : '0',
    finalizedBlock: f.finalizedBlock ?? '0',
    generatedAt: new Date().toISOString(),
    indexed: srcs.length > 0,
  };
}

// ---------------------------------------------------------------- streaming scans

const FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * The named `args` fields of matching events, streamed in (block, log) order: SQLite extracts the fields, so no
 * row's JSON is parsed in JS, no StoredEvent is built, and the result set is never held in memory (aggregates used
 * to load every event first). Sums stay in JS BigInt on purpose: amounts are uint256 decimal strings and SQLite
 * integers are 64-bit. A missing field reads as `null`, like the `undefined` of the former `e.args.x`.
 */
function* eventFields<K extends string>(
  db: Db,
  q: { chainId: number; contract: string; names: readonly string[]; since?: number | null; until?: number | undefined },
  fields: readonly K[],
): Generator<{ name: string } & Record<K, string | null>> {
  for (const f of fields) if (!FIELD.test(f)) throw new Error(`bad field ${f}`);
  const where = ['chain_id = ?', 'contract = ?', `name IN (${q.names.map(() => '?').join(', ')})`];
  const params: (string | number)[] = [q.chainId, q.contract, ...q.names];
  if (q.since !== undefined && q.since !== null) (where.push('block_timestamp >= ?'), params.push(q.since));
  if (q.until !== undefined) (where.push('block_timestamp < ?'), params.push(q.until));
  // Same forced index as queryEvents (red team SVC-04).
  const sql = `SELECT name${fields.map((f) => `, json_extract(args, '$.${f}') AS ${f}`).join('')} FROM events INDEXED BY events_by_contract WHERE ${where.join(' AND ')} ORDER BY block_number, log_index`;
  yield* db.prepare(sql).iterate(...params) as Iterable<{ name: string } & Record<K, string | null>>;
}

// ---------------------------------------------------------------- revenue

export type Period = 'all' | '24h' | '7d' | '30d';
const PERIOD_SECONDS: Record<Period, number | null> = { all: null, '24h': 86_400, '7d': 604_800, '30d': 2_592_000 };

export function periodFloor(period: Period, nowSec = Math.floor(Date.now() / 1000)): number | null {
  const s = PERIOD_SECONDS[period];
  return s === null ? null : nowSec - s;
}

export function revenueSummary(db: Db, chainId: number, period: Period, range: { from?: number; to?: number } = {}) {
  const pf = periodFloor(period);
  const since = range.from !== undefined ? Math.max(range.from, pf ?? 0) : pf;
  const until = range.to;
  const fee = eventFields(db, { chainId, contract: 'FeeCollector', names: ['FeeReceived', 'ReceiptRefunded', 'ReceiptSettled'], since, until }, ['asset', 'amount', 'productId']);
  const settlements = eventFields(db, { chainId, contract: 'RevenueRouter', names: ['SettlementExecuted'], since, until }, ['asset', 'toBuyback', 'toRewards', 'toTeam', 'dustCarried']);
  const byAsset = new Map<string, { received: bigint; refunded: bigint; settled: bigint; products: Map<string, bigint>; split: { hoodlock: bigint; lockers: bigint; team: bigint }; dust: bigint }>();
  const get = (a: string) => {
    if (!byAsset.has(a)) byAsset.set(a, { received: 0n, refunded: 0n, settled: 0n, products: new Map(), split: { hoodlock: 0n, lockers: 0n, team: 0n }, dust: 0n });
    return byAsset.get(a)!;
  };
  for (const e of fee) {
    const g = get(e.asset!);
    const amt = BigInt(e.amount!);
    if (e.name === 'FeeReceived') {
      g.received += amt;
      g.products.set(e.productId!, (g.products.get(e.productId!) ?? 0n) + amt);
    } else if (e.name === 'ReceiptRefunded') {
      g.refunded += amt;
      const p = e.productId!;
      g.products.set(p, (g.products.get(p) ?? 0n) - amt);
    } else g.settled += amt;
  }
  for (const e of settlements) {
    const g = get(e.asset!);
    g.split.hoodlock += BigInt(e.toBuyback!);
    g.split.lockers += BigInt(e.toRewards!);
    g.split.team += BigInt(e.toTeam!);
    g.dust = BigInt(e.dustCarried!);
  }
  return {
    apiVersion: API_VERSION,
    period,
    range: { from: since, to: until ?? null },
    provenance: provenance(db, chainId, ['FeeCollector', 'RevenueRouter']),
    byAsset: [...byAsset.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([asset, g]) => {
        const meta = assetMeta(db, chainId, asset);
        return {
          asset: { assetId: meta.assetId, symbol: meta.symbol, decimals: meta.decimals ?? 0, decimalsVerified: meta.decimals !== null },
          received: g.received.toString(),
          refunded: g.refunded.toString(),
          realized: g.settled.toString(),
          pending: (g.received - g.refunded - g.settled).toString(),
          allocated: { hoodlock: g.split.hoodlock.toString(), lockers: g.split.lockers.toString(), team: g.split.team.toString(), dust: g.dust.toString() },
          byProduct: [...g.products.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([product, amount]) => ({ product, amount: amount.toString() })),
        };
      }),
    fiat: null,
    notes: ['Amounts are raw base units per asset; different assets are never summed.', 'realized = settled into the 40/50/10 split; pending = received − refunded − settled.'],
  };
}

export interface CursorPos {
  block: bigint;
  logIndex: number;
}
export const encodeCursor = (e: { blockNumber: bigint; logIndex: number }) => Buffer.from(`${e.blockNumber}:${e.logIndex}`).toString('base64url');
export function decodeCursor(c: string): CursorPos | null {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(c)) return null;
  const raw = Buffer.from(c, 'base64url').toString('utf8');
  const m = /^(0|[1-9]\d{0,14}):(0|[1-9]\d{0,8})$/.exec(raw);
  // Canonical only: exactly one cursor string per position.
  if (!m || Buffer.from(raw).toString('base64url') !== c) return null;
  return { block: BigInt(m[1]!), logIndex: Number(m[2]) };
}

function page<T>(db: Db, q: Parameters<typeof queryEvents>[1] & { limit: number }, map: (e: StoredEvent<Record<string, string>>) => T) {
  const rows = queryEvents<Record<string, string>>(db, { ...q, limit: q.limit + 1, order: 'desc' });
  const items = rows.slice(0, q.limit);
  const next = rows.length > q.limit ? encodeCursor(items[items.length - 1]!) : null;
  return { items: items.map(map), nextCursor: next };
}

const evMeta = (e: StoredEvent) => ({ block: e.blockNumber.toString(), blockTimestamp: Number(e.blockTimestamp), txHash: e.txHash, logIndex: e.logIndex, contract: e.address });

/**
 * Settled/refunded status of the given receipt keys only (the page being returned), last event wins. This used to
 * replay every settle/refund event of the chain on each (unmemoised) page request. Indexed by
 * `events_feecollector_by_key` (indexer migration 4) when present.
 */
function receiptStatus(db: Db, chainId: number, keys: string[]): Map<string, 'settled' | 'refunded'> {
  const status = new Map<string, 'settled' | 'refunded'>();
  if (!keys.length) return status;
  const indexed = db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'events_feecollector_by_key'`).get() !== undefined;
  // With the key index: one index probe per page key (CROSS JOIN keeps json_each as the outer loop; without the
  // hint the planner prefers events_by_contract). Without it (schema < 4): one pass over the settle/refund rows,
  // as before, but filtered in SQL.
  const sql = indexed
    ? `SELECT j.value AS k, e.name AS name FROM json_each(?1) AS j CROSS JOIN events AS e INDEXED BY events_feecollector_by_key
       WHERE e.chain_id = ?2 AND e.contract = 'FeeCollector' AND json_extract(e.args, '$.key') = j.value AND e.name IN ('ReceiptSettled', 'ReceiptRefunded')
       ORDER BY e.block_number, e.log_index`
    : `SELECT json_extract(args, '$.key') AS k, name FROM events INDEXED BY events_by_contract
       WHERE chain_id = ?2 AND contract = 'FeeCollector' AND name IN ('ReceiptSettled', 'ReceiptRefunded') AND json_extract(args, '$.key') IN (SELECT value FROM json_each(?1))
       ORDER BY block_number, log_index`;
  const rows = db.prepare(sql).iterate(JSON.stringify(keys), chainId) as Iterable<{ k: string; name: string }>;
  for (const r of rows) status.set(r.k, r.name === 'ReceiptSettled' ? 'settled' : 'refunded');
  return status;
}

export function receipts(db: Db, chainId: number, limit: number, after?: CursorPos) {
  const pg = page(db, { chainId, contract: 'FeeCollector', names: ['FeeReceived'], limit, ...(after ? { after } : {}) }, (e) => e);
  const status = receiptStatus(db, chainId, [...new Set(pg.items.map((e) => e.args.key!))]);
  const items = pg.items.map((e) => {
    const meta = assetMeta(db, chainId, e.args.asset!);
    return {
      receiptKey: e.args.key!,
      receiptId: e.args.receiptId!,
      productId: e.args.productId!,
      chainId,
      asset: { assetId: meta.assetId, symbol: meta.symbol, decimals: meta.decimals ?? 0, amount: e.args.amount! },
      status: status.get(e.args.key!) ?? 'received',
      ...evMeta(e),
    };
  });
  return { items, nextCursor: pg.nextCursor };
}

export function allocations(db: Db, chainId: number, limit: number, after?: CursorPos) {
  return page(db, { chainId, contract: 'RevenueRouter', names: ['SettlementExecuted'], limit, ...(after ? { after } : {}) }, (e) => {
    const amount = BigInt(e.args.amount!);
    return {
      settlementId: e.args.settlementId!,
      asset: assetMeta(db, chainId, e.args.asset!).assetId,
      receiptCount: Number(e.args.receiptCount),
      amount: amount.toString(),
      toBuyback: e.args.toBuyback!,
      toRewards: e.args.toRewards!,
      toTeam: e.args.toTeam!,
      dustCarried: e.args.dustCarried!,
      bps: { buyback: 4000, rewards: 5000, team: 1000 },
      ...evMeta(e),
    };
  });
}

export function buybacks(db: Db, chainId: number, limit: number, after?: CursorPos) {
  return page(db, { chainId, contract: 'BuybackExecutor', names: ['BuybackAttempted', 'BuybackAttemptFailed', 'LockPurchased'], limit, ...(after ? { after } : {}) }, (e) => ({
    type: e.name,
    attemptId: e.args.attemptId ?? null,
    purchaseId: e.args.purchaseId ?? null,
    assetIn: e.args.assetIn ? assetMeta(db, chainId, e.args.assetIn).assetId : null,
    adapter: e.args.adapter ?? null,
    amountIn: e.args.amountIn ?? null,
    minOut: e.args.minOut ?? null,
    lockOut: e.args.lockOut ?? null,
    quotedOut: e.args.quotedOut ?? null,
    failureReason: e.name === 'BuybackAttemptFailed' ? (e.args.reason ?? null) : null,
    ...evMeta(e),
  }));
}

export function burns(db: Db, chainId: number, limit: number, after?: CursorPos) {
  return page(db, { chainId, contract: 'BurnVerifier', names: ['BurnQueued', 'LockBurned', 'LockSentToIrrecoverableAddress', 'BurnAttemptFailed'], limit, ...(after ? { after } : {}) }, (e) => ({
    type: e.name,
    kind: e.name === 'LockBurned' ? 'supply_reducing_burn' : e.name === 'LockSentToIrrecoverableAddress' ? 'irrecoverable_transfer_not_supply_reduction' : e.name === 'BurnQueued' ? 'queued' : 'failed',
    burnId: e.args.burnId ?? null,
    purchaseId: e.args.purchaseId ?? null,
    amount: e.args.amount ?? null,
    supplyBefore: e.args.supplyBefore ?? null,
    supplyAfter: e.args.supplyAfter ?? null,
    irrecoverableAddress: e.args.irrecoverableAddress ?? null,
    ...evMeta(e),
  }));
}

export function teamLedger(db: Db, chainId: number, limit: number, after?: CursorPos) {
  return page(
    db,
    { chainId, contract: 'TeamTreasuryLedger', names: ['AllocationReceived', 'TeamWithdrawal', 'DestinationProposed', 'DestinationActivated', 'DestinationProposalCancelled'], limit, ...(after ? { after } : {}) },
    (e) => ({
      type: e.name,
      asset: e.args.asset ? assetMeta(db, chainId, e.args.asset).assetId : null,
      amount: e.args.amount ?? null,
      totalCredited: e.args.totalCredited ?? null,
      destination: e.args.destination ?? null,
      disclosure: e.args.disclosure ?? null,
      eta: e.args.eta ?? null,
      ...evMeta(e),
    }),
  );
}

// ---------------------------------------------------------------- epochs

export const METHODOLOGY = {
  status: 'Not final yet: the reward rules still need approval. Weekly settlement is switched off until then.',
  document: 'docs/reward-policy.md',
  weighting: 'weight(account) = Σ amount × seconds a lock of $OMEGA on HoodLock was eligible and owned by the account within [epochStart, epochEnd)',
  eligibility: ['token == configured $OMEGA', 'not withdrawn', 'block time < unlockTime (past-unlock is ineligible)', 'ownership transfers move weight from the transfer time', 'extend is prospective'],
  allocation: 'floor(epochFunding × weight / totalWeight) per asset; remainder stays in the epoch',
  leaf: 'keccak256(bytes.concat(keccak256(abi.encode(chainid, distributor, epoch, account, asset, amount))))',
  tree: 'sorted-pair keccak256; leaves sorted ascending; odd node promoted',
  trust: 'Centrally computed snapshot with a public challenge window and guardian veto — not trustless. Anyone can recompute the root from the published bundle.',
};

function epochFundingClaims(db: Db, chainId: number) {
  const m = new Map<string, Map<string, { funding: bigint; claimed: bigint; retainedOut: bigint }>>();
  const get = (ep: string, asset: string) => {
    if (!m.has(ep)) m.set(ep, new Map());
    const x = m.get(ep)!;
    if (!x.has(asset)) x.set(asset, { funding: 0n, claimed: 0n, retainedOut: 0n });
    return x.get(asset)!;
  };
  for (const e of eventFields(db, { chainId, contract: 'RewardDistributor', names: ['EpochFunded', 'Claimed', 'RetainedZeroEligible', 'UnclaimedExpired'] }, ['epoch', 'asset', 'amount'])) {
    const g = get(e.epoch!, e.asset!);
    if (e.name === 'EpochFunded') g.funding += BigInt(e.amount!);
    else if (e.name === 'Claimed') g.claimed += BigInt(e.amount!);
    else g.retainedOut += BigInt(e.amount!);
  }
  return m;
}

function rootEvents(db: Db, chainId: number) {
  const m = new Map<string, { root: string; totalEligibleWeight: string; snapshotHash: string; activatesAt: string; txHash: string; vetoed: boolean }>();
  for (const e of queryEvents<Record<string, string>>(db, { chainId, contract: 'RewardDistributor', names: ['RootProposed', 'RootVetoed'] })) {
    if (e.name === 'RootProposed') m.set(e.args.epoch!, { root: e.args.root!, totalEligibleWeight: e.args.totalEligibleWeight!, snapshotHash: e.args.snapshotHash!, activatesAt: e.args.activatesAt!, txHash: e.txHash, vetoed: false });
    else if (m.has(e.args.epoch!)) m.get(e.args.epoch!)!.vetoed = true;
  }
  return m;
}

export function epochs(db: Db, chainId: number) {
  const snaps = listSnapshots(db, { chainId });
  const fc = epochFundingClaims(db, chainId);
  const roots = rootEvents(db, chainId);
  const ids = new Set<string>([...snaps.map((s) => String(s.epoch)), ...fc.keys(), ...roots.keys()]);
  return [...ids]
    .sort((a, b) => Number(BigInt(b) - BigInt(a)))
    .map((id) => {
      const s = snaps.find((x) => String(x.epoch) === id) ?? null;
      const r = roots.get(id) ?? null;
      const f = fc.get(id) ?? new Map();
      return {
        epoch: Number(id),
        status: r ? (r.vetoed ? 'vetoed' : 'published') : s ? 'computed' : 'open_or_unfunded',
        computed: s ? { root: s.root, snapshotHash: s.snapshotHash, totalWeight: s.totalWeight, blockRange: { from: String(s.fromBlock), to: String(s.toBlock), toBlockHash: s.toBlockHash }, codeVersion: s.codeVersion, computedAt: s.computedAt } : null,
        onchainRoot: r,
        perAsset: [...f.entries()].map(([asset, v]) => ({ asset: assetMeta(db, chainId, asset).assetId, funding: v.funding.toString(), claimed: v.claimed.toString(), retainedOut: v.retainedOut.toString(), unclaimed: (v.funding - v.claimed - v.retainedOut).toString() })),
      };
    });
}

/**
 * Parsed snapshots by (chain, epoch, row id, computed_at). A bundle holds every leaf and proof, so re-reading and
 * re-parsing it on each `/proof/:address` request let one client keep the API busy (red team SVC-01). Rows are
 * immutable once written (only `status` changes), so the row id plus computed_at identifies the content.
 */
const SNAPSHOT_MEMOS = new WeakMap<Db, Map<string, Snapshot>>();
const SNAPSHOT_MEMO_MAX = 8;
export function epochSnapshot(db: Db, chainId: number, epoch: number): Snapshot | null {
  const head = db.prepare(`SELECT rowid AS id, computed_at FROM epoch_snapshots WHERE chain_id = ? AND epoch = ? AND status != 'superseded' ORDER BY computed_at DESC LIMIT 1`).get(chainId, epoch) as { id: number; computed_at: string } | undefined;
  if (!head) return null;
  const key = `${chainId}:${epoch}:${head.id}:${head.computed_at}`;
  let SNAPSHOT_MEMO = SNAPSHOT_MEMOS.get(db);
  if (!SNAPSHOT_MEMO) SNAPSHOT_MEMOS.set(db, (SNAPSHOT_MEMO = new Map()));
  const hit = SNAPSHOT_MEMO.get(key);
  if (hit) return hit;
  const r = db.prepare('SELECT bundle FROM epoch_snapshots WHERE rowid = ?').get(head.id) as { bundle: string } | undefined;
  if (!r) return null;
  const snap = parseSnapshot(r.bundle);
  while (SNAPSHOT_MEMO.size >= SNAPSHOT_MEMO_MAX) SNAPSHOT_MEMO.delete(SNAPSHOT_MEMO.keys().next().value!);
  SNAPSHOT_MEMO.set(key, snap);
  return snap;
}

// ---------------------------------------------------------------- registry + HoodLock

const OMEGA_CONTRACTS = ['AssetRegistry', 'FeeCollector', 'RevenueRouter', 'BuybackReserve', 'BuybackExecutor', 'BurnVerifier', 'RewardDistributor', 'TeamTreasuryLedger', 'HoodLockEligibilityAdapter'];
const PUBLIC_CHAINS = [4663, 46630];

/** True when Omega contracts are deployed (deployments loader) or indexed on `chainId`. */
export function omegaDeployed(db: Db, chainId: number): boolean {
  return !!OMEGA_DEPLOYMENTS[chainId] || sourceHeads(db).some((s) => s.chainId === chainId && s.kind === 'economics');
}

/**
 * Registry rows. A chain with a deployments file (@omega/chain OMEGA_DEPLOYMENTS, generated from the founder's
 * /admin/deploy download) lists every deployed key with its address and whether the indexer reads it. A chain with
 * indexed Omega sources but no file (local anvil, rehearsals) lists those sources. Otherwise: "not deployed" rows.
 */
export function contractRegistry(db: Db) {
  const srcs = sourceHeads(db);
  const out: Record<string, unknown>[] = [];
  const base = { owner: 'Omega', upgradeable: false, sourceVerified: false, eventSchema: 'contracts/README.md#events-schema-indexer-contract' };
  const chainIds = [...new Set([...PUBLIC_CHAINS, ...Object.keys(OMEGA_DEPLOYMENTS).map(Number), ...srcs.filter((s) => s.kind === 'economics').map((s) => s.chainId)])].sort((a, b) => a - b);
  for (const chainId of chainIds) {
    const chain = chainId === 31337 ? 'Local Anvil' : (getChain(chainId)?.name ?? String(chainId));
    const dep = OMEGA_DEPLOYMENTS[chainId];
    // Agent wallet factories are listed too; vaults and v2 agent wallets (one source each) are not listed one by one.
    const indexed = srcs.filter((s) => s.chainId === chainId && (s.kind === 'economics' || s.kind === 'agents'));
    if (dep) {
      for (const [key, address] of Object.entries(dep.contracts).sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (address.toLowerCase() === ZERO_ADDRESS) continue;
        const a = address.toLowerCase();
        out.push({ chainId, chain, name: DEPLOYMENT_KEY_CONTRACTS[key] ?? key, key, address: a, status: 'deployed', deployedAt: dep.deployedAt, planHash: dep.planHash, indexed: indexed.some((s) => s.address === a), ...base });
      }
    } else if (indexed.length) {
      for (const s of indexed.filter((x) => x.contract !== 'OmegaVault' && x.contract !== 'OmegaAgentWalletV2')) out.push({ chainId, chain, name: s.contract, address: s.address, status: chainId === 31337 ? 'local anvil (test only)' : 'indexed (no deployments file in this build)', indexed: true, ...base });
    } else if (PUBLIC_CHAINS.includes(chainId)) {
      for (const name of OMEGA_CONTRACTS) out.push({ chainId, chain, name, address: null, status: 'not deployed', ...base });
    }
  }
  for (const [chainId, d] of Object.entries(HOODLOCK_DEPLOYMENTS)) {
    out.push({ chainId: Number(chainId), chain: getChain(Number(chainId))?.name ?? chainId, name: 'HoodLock RobinhoodLocker', address: d.address, status: 'external (third-party, read-only)', owner: 'HoodLock (not Omega)', upgradeable: null, sourceVerified: null, evidence: 'bytecode present; read-only calls verified 2026-12-14', indexed: srcs.some((s) => s.address === d.address) });
  }
  return out;
}

export function registryNote(db: Db): string {
  const deployed = PUBLIC_CHAINS.filter((c) => omegaDeployed(db, c));
  const hl = 'HoodLock is a third-party contract that Omega reads and never modifies.';
  return deployed.length ? `Omega contracts are deployed on chain ${deployed.join(', ')}; addresses come from the published deployments file. ${hl}` : `Omega contracts are not deployed on any public chain. ${hl}`;
}

// ---------------------------------------------------------------- fees (OmegaFeeConfig)

const PRODUCT_BY_ID = new Map(FEE_SCHEDULE.map((f) => [keccak256(toHex(f.key)).toLowerCase(), f]));

export interface FeeRowOut {
  key: string | null;
  productId: string;
  label: string;
  appliesTo: string | null;
  bps: number;
  pending: { bps: number; eta: number } | null;
}

/**
 * The fee table, replayed from indexed OmegaFeeConfig events (constructor FeeSet per initial product, then
 * FeeSet / FeeIncreaseQueued / FeeChangeCancelled / TimelockSet / Stable*). Deployed but not indexed yet: the rates it
 * was deployed with, `source: 'deployment-start'`, `charged: true`. Not deployed: the approved starting values with
 * `source: 'approved-defaults'` and `charged: false`, never presented as live.
 */
export function feeTable(db: Db, chainId: number) {
  const src = sourceHeads(db).find((s) => s.chainId === chainId && s.contract === 'OmegaFeeConfig');
  const common = { apiVersion: API_VERSION, chainId, capBps: 100, freeProducts: FREE_PRODUCTS };
  const deployedAt = OMEGA_DEPLOYMENTS[chainId]?.contracts.feeConfig;
  const deployed = !!deployedAt && deployedAt.toLowerCase() !== ZERO_ADDRESS;
  const startEvents = src ? queryEvents<Record<string, string>>(db, { chainId, contract: 'OmegaFeeConfig', address: src.address }) : [];
  // Red team RT3-API-01: right after a restart the indexer has registered the source (checkpoint below the deployment
  // block) but not yet read the constructor's FeeSet events. Replaying nothing gave `source: onchain-events` with 0
  // rows, i.e. "no fees", for as long as the catch-up took. No FeeSet / FeeIncreaseQueued yet = not indexed yet.
  const notIndexedYet = !src || !startEvents.some((e) => e.name === 'FeeSet' || e.name === 'FeeIncreaseQueued');
  if (notIndexedYet && deployed) {
    // Deployed (published deployments file) but this database has not indexed its events yet. The constructor set the
    // approved starting values at deployment and they applied at once (no timelock for initial rates). Add-on products
    // (FEE_SCHEDULE `addOn`) are not part of the core deployment and read 0 on-chain until added.
    return {
      ...common,
      source: 'deployment-start' as const,
      charged: true,
      address: deployedAt!.toLowerCase(),
      timelockSeconds: FEE_NOTICE_HOURS * 3600,
      pendingTimelock: null,
      stables: [],
      rows: FEE_SCHEDULE.filter((f) => !f.addOn).map((f): FeeRowOut => ({ key: f.key, productId: keccak256(toHex(f.key)), label: f.label, appliesTo: f.appliesTo, bps: f.startingBps, pending: null })),
      lastChange: null,
      provenance: provenance(db, chainId, ['OmegaFeeConfig']),
      note: 'OmegaFeeConfig is deployed and charging. Its events are not indexed here yet, so these are the rates it was deployed with; any later change shows once the indexer catches up.',
    };
  }
  if (!src) {
    return {
      ...common,
      source: 'approved-defaults' as const,
      charged: false,
      address: null,
      timelockSeconds: FEE_NOTICE_HOURS * 3600,
      pendingTimelock: null,
      stables: [],
      rows: FEE_SCHEDULE.map((f): FeeRowOut => ({ key: f.key, productId: keccak256(toHex(f.key)), label: f.label, appliesTo: f.appliesTo, bps: f.startingBps, pending: null })),
      lastChange: null,
      provenance: provenance(db, chainId, ['OmegaFeeConfig']),
      note: 'OmegaFeeConfig is not deployed on this chain: these are the approved starting values and nothing is charged.',
    };
  }
  const evs = startEvents;
  const fee = new Map<string, number>();
  const pending = new Map<string, { bps: number; eta: number }>();
  const stables = new Set<string>();
  let timelock = FEE_NOTICE_HOURS * 3600;
  let pendingTimelock: { seconds: number; eta: number } | null = null;
  let last: StoredEvent | null = null;
  for (const e of evs) {
    const a = e.args;
    switch (e.name) {
      case 'FeeSet': {
        const p = a.product!;
        const nb = Number(a.newBps);
        // applyFee deletes the pending entry and emits FeeSet(new = pending.bps). A plain decrease can never equal a
        // queued increase (fees only fall below the value the increase was queued from), so equality means "applied".
        if (pending.get(p)?.bps === nb) pending.delete(p);
        fee.set(p, nb);
        last = e;
        break;
      }
      case 'FeeIncreaseQueued':
        pending.set(a.product!, { bps: Number(a.newBps), eta: Number(a.eta) });
        if (!fee.has(a.product!)) fee.set(a.product!, Number(a.currentBps));
        last = e;
        break;
      case 'FeeChangeCancelled':
        pending.delete(a.product!);
        last = e;
        break;
      case 'TimelockSet':
        if (pendingTimelock && pendingTimelock.seconds === Number(a.newDelay)) pendingTimelock = null;
        timelock = Number(a.newDelay);
        break;
      case 'TimelockDecreaseQueued':
        pendingTimelock = { seconds: Number(a.newDelay), eta: Number(a.eta) };
        break;
      case 'TimelockDecreaseCancelled':
        pendingTimelock = null;
        break;
      case 'StableAdded':
        stables.add(a.token!);
        break;
      case 'StableRemoved':
        stables.delete(a.token!);
        break;
    }
  }
  const known = FEE_SCHEDULE.map((f) => keccak256(toHex(f.key)).toLowerCase());
  const ids = [...known.filter((id) => fee.has(id) || pending.has(id)), ...[...fee.keys(), ...pending.keys()].filter((id) => !known.includes(id))];
  const rows = [...new Set(ids)].map((id): FeeRowOut => {
    const f = PRODUCT_BY_ID.get(id);
    return { key: f?.key ?? null, productId: id, label: f?.label ?? 'Unlisted product', appliesTo: f?.appliesTo ?? null, bps: fee.get(id) ?? 0, pending: pending.get(id) ?? null };
  });
  return {
    ...common,
    source: 'onchain-events' as const,
    charged: true,
    address: src.address,
    timelockSeconds: timelock,
    pendingTimelock,
    stables: [...stables].sort(),
    rows,
    lastChange: last ? { block: last.blockNumber.toString(), blockTimestamp: Number(last.blockTimestamp), txHash: last.txHash } : null,
    provenance: provenance(db, chainId, ['OmegaFeeConfig']),
    note: 'Replayed from finalized OmegaFeeConfig events. A fee is charged only where the product contract is deployed; products missing here read 0 on-chain.',
  };
}

// ---------------------------------------------------------------- activity (aggregates only)

/**
 * Aggregate usage of Omega's own contracts: swaps, fee wrappers, fee sinks, vaults. Counts and per-asset totals only;
 * no user addresses are returned (they are public on-chain, but this API does not list people).
 */
/** Fee wrappers and swap adapters write native ETH as address(0); the economics contracts use 0xeeee…eeee. */
const normAsset = (a: string) => (a.toLowerCase() === ZERO_ADDRESS ? NATIVE : a.toLowerCase());

export function activity(db: Db, chainId: number) {
  const totals = (contract: string, names: string[], asset: string, amount: string) => {
    const m = new Map<string, { count: number; amount: bigint }>();
    let count = 0;
    for (const e of eventFields(db, { chainId, contract, names }, [asset, amount])) {
      count++;
      const raw = e[asset];
      if (!raw) continue;
      const a = normAsset(raw);
      const g = m.get(a) ?? { count: 0, amount: 0n };
      g.count++;
      g.amount += BigInt(e[amount] ?? '0');
      m.set(a, g);
    }
    return { count, byAsset: [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([a, g]) => ({ asset: assetMeta(db, chainId, a), count: g.count, amount: g.amount.toString() })) };
  };
  const wrappers = ['OmegaAcrossFeeWrapper', 'OmegaRelayFeeWrapper', 'OmegaCanonicalWithdrawFeeWrapper', 'OmegaTransferFeeRouter'];
  const byProduct = new Map<string, { count: number; fees: Map<string, bigint> }>();
  for (const c of wrappers) {
    for (const e of eventFields(db, { chainId, contract: c, names: ['OmegaFeeTaken'] }, ['product', 'asset', 'fee'])) {
      const g = byProduct.get(e.product!) ?? { count: 0, fees: new Map() };
      g.count++;
      const asset = normAsset(e.asset!);
      g.fees.set(asset, (g.fees.get(asset) ?? 0n) + BigInt(e.fee!));
      byProduct.set(e.product!, g);
    }
  }
  const vaultCounts = eventCounts(db, chainId, 'OmegaVault');
  return {
    apiVersion: API_VERSION,
    chainId,
    deployed: omegaDeployed(db, chainId),
    swaps: {
      universal: totals('OmegaUniversalSwapAdapter', ['UniversalSwapExecuted'], 'feeToken', 'feeAmount'),
      v3: totals('OmegaSwapFeeAdapter', ['SwapExecuted'], 'tokenIn', 'feeAmount'),
    },
    feeWrappers: [...byProduct.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([product, g]) => ({
      productId: product,
      key: PRODUCT_BY_ID.get(product)?.key ?? null,
      count: g.count,
      fees: [...g.fees.entries()].map(([a, v]) => ({ asset: assetMeta(db, chainId, a), amount: v.toString() })),
    })),
    feeSinks: { flushes: totals('OmegaFeeSink', ['Flushed'], 'asset', 'amount') },
    vaults: {
      created: eventCounts(db, chainId, 'OmegaVaultFactory').VaultCreated ?? 0,
      deposits: vaultCounts.Deposited ?? 0,
      authorizedActions: vaultCounts.Authorized ?? 0,
      recoveriesFinalized: vaultCounts.RecoveryFinalized ?? 0,
    },
    provenance: provenance(db, chainId, ['OmegaUniversalSwapAdapter', 'OmegaSwapFeeAdapter', 'OmegaVaultFactory', 'OmegaFeeSink', ...wrappers]),
    notes: ['Counts and per-asset totals only; amounts are raw base units and different assets are never summed.', 'Swap totals are the Omega fee taken (feeToken / feeAmount), not swap volume.'],
  };
}

/**
 * Lock state for /v1/hoodlock/stats as one SQL aggregate (follow-up to red team SVC-01: replaying every event in JS
 * held ~1 GB at 200k events). Same rules as the former JS replay, which the test `hoodlockStats.sql.test.ts` keeps
 * as the reference:
 * - a lock exists once it has a `Locked` event; the LAST `Locked` (block, log order) gives its token and unlockTime;
 * - it is withdrawn when its last `Withdrawn` comes after its last `Locked` (a later `Locked` reopens it);
 * - the last `Extended` of a lock, wherever it falls, replaces unlockTime;
 * - `LockOwnershipTransferred` changes only the owner, which no total uses.
 * Positions are compared as fixed-width strings (block 20 digits, log index 10), and uint256 unlock times as
 * decimal strings by length then text, so no value is narrowed to a 64-bit integer. Uses the covering partial index
 * `events_hoodlock_by_id` (indexer migration 4) when present.
 */
const HOODLOCK_STATE_SQL = `
WITH st AS (
  SELECT
    MAX(CASE WHEN name = 'Locked' THEN printf('%020d%010d', block_number, log_index) END) AS lp,
    MAX(CASE WHEN name = 'Withdrawn' THEN printf('%020d%010d', block_number, log_index) END) AS wp,
    substr(MAX(CASE WHEN name = 'Locked' THEN printf('%020d%010d', block_number, log_index) || json_extract(args, '$.token') END), 31) AS token,
    substr(MAX(CASE WHEN name = 'Locked' THEN printf('%020d%010d', block_number, log_index) || json_extract(args, '$.unlockTime') END), 31) AS lockedUntil,
    substr(MAX(CASE WHEN name = 'Extended' THEN printf('%020d%010d', block_number, log_index) || json_extract(args, '$.newUnlockTime') END), 31) AS extendedUntil
  FROM events
  WHERE chain_id = :chain AND contract = 'RobinhoodLocker' AND name IN ('Locked', 'Withdrawn', 'Extended')
  GROUP BY json_extract(args, '$.id')
), locks AS (
  SELECT token, ltrim(COALESCE(extendedUntil, lockedUntil), '0') AS ut, (wp IS NULL OR wp < lp) AS isOpen FROM st WHERE lp IS NOT NULL
)
SELECT
  COALESCE(SUM(isOpen), 0) AS notWithdrawn,
  COALESCE(SUM(isOpen AND (length(ut) > length(:asOf) OR (length(ut) = length(:asOf) AND ut > :asOf))), 0) AS stillLocked,
  COUNT(DISTINCT token) AS distinctTokens
FROM locks`;

export function hoodlockStats(db: Db, chainId: number) {
  const dep = HOODLOCK_DEPLOYMENTS[chainId];
  const src = sourceHeads(db).find((s) => s.chainId === chainId && s.kind === 'hoodlock');
  if (!src) return { chainId, locker: dep?.address ?? null, indexed: false, totals: null, indexedRange: null, freshness: freshness(db, chainId) };
  const counts = eventCounts(db, chainId, 'RobinhoodLocker');
  const top = db.prepare('SELECT timestamp FROM blocks WHERE chain_id = ? AND number = ?').get(chainId, Number(src.checkpointBlock)) as { timestamp: number } | undefined;
  const asOf = top ? BigInt(top.timestamp) : null;
  // asOf = null: stillLocked is not reported; '0' only keeps the comparison well-formed.
  const agg = db.prepare(HOODLOCK_STATE_SQL).get({ chain: chainId, asOf: asOf?.toString() ?? '0' }) as { notWithdrawn: number; stillLocked: number; distinctTokens: number };
  const range = db.prepare(`SELECT MIN(block_number) AS a, MAX(block_number) AS b FROM events WHERE chain_id = ? AND contract = 'RobinhoodLocker'`).get(chainId) as { a: number | null; b: number | null };
  return {
    chainId,
    locker: src.address,
    indexed: true,
    totals: {
      locksCreated: counts.Locked ?? 0,
      withdrawals: counts.Withdrawn ?? 0,
      extensions: counts.Extended ?? 0,
      ownershipTransfers: counts.LockOwnershipTransferred ?? 0,
      feeChanges: counts.FeeChanged ?? 0,
      notWithdrawn: Number(agg.notWithdrawn),
      stillLockedAtIndexedHead: asOf === null ? null : Number(agg.stillLocked),
      distinctTokens: Number(agg.distinctTokens),
    },
    indexedRange: { fromBlock: src.startBlock.toString(), toBlock: src.checkpointBlock.toString(), toBlockTimestamp: asOf?.toString() ?? null, firstEventBlock: range.a?.toString() ?? null, lastEventBlock: range.b?.toString() ?? null },
    cutoff: cutoffLabel(src.headSource),
    freshness: freshness(db, chainId),
    notes: ['Counts are reconstructed from Locked/Withdrawn/Extended/LockOwnershipTransferred events, not from locksByOwner (which is not pruned on transfer).', hoodlockRewardsNote()],
  };
}

export function hoodlockEvents(db: Db, chainId: number, limit: number, after?: CursorPos) {
  return page(db, { chainId, contract: 'RobinhoodLocker', limit, ...(after ? { after } : {}) }, (e) => ({ type: e.name, ...e.args, ...evMeta(e) }));
}

export function proofFor(snap: Snapshot, account: string) {
  const a = account.toLowerCase();
  return snap.leaves.filter((l) => l.account === a).map((l) => ({ asset: l.asset, amount: l.amount.toString(), leaf: l.leaf, proof: l.proof }));
}

export { splitOf };

/** Human label for the cutoff the indexer actually used. Never claims finality it did not observe. */
export function cutoffLabel(headSource: string | null): string {
  switch (headSource) {
    case 'finalized_tag': return 'finalized block tag';
    case 'depth_fallback': return 'latest minus a fixed depth (node did not answer finalized)';
    case 'latest_minus_confirmations': return 'latest minus confirmations (not finalized)';
    default: return 'unknown (not recorded by this indexer run)';
  }
}
