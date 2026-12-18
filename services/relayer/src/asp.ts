/**
 * ASP (association set provider) postman, run inside the relay with RELAYER_ASP=true.
 *
 * Each OMEGA privacy pool has an immutable ASP_POSTMAN that alone can call `setAspRoot(root, metadata)`, and a private
 * withdrawal must prove that its label is in the pool's CURRENT aspRoot. This module:
 *   1. watches `Deposited` on every official pool (backfill from a start block, then follow the head), persisting each
 *      deposit and its policy decision in the store (sqlite on /data);
 *   2. applies the policy (below);
 *   3. computes the Poseidon Merkle root (asptree.ts, depth 20, approval order) of each pool's approved labels and
 *      sends `setAspRoot` from the postman key when it changed (at most once per publish interval per pool);
 *   4. serves the published set: GET /v1/asp?pool=0x… → { pool, root, labels, policy }.
 *
 * Policy:
 *   - direct deposit (depositor is not an allowlisted shielded adapter): approved `delayS` seconds after its block
 *     time unless the depositor is on the denylist (then `denied`).
 *   - deposit made by an allowlisted shielded adapter (swap / send / bridge): approved only if the same transaction
 *     shows the value left an OFFICIAL pool into that adapter: the nearest `Withdrawn(recipient = adapter)` before
 *     the deposit was emitted by an official pool, and that pool's `ShieldedActionExecuted(adapter)` follows the
 *     deposit. Otherwise `rejected` (red team RT2-P-04: a self-made pool with its own postman must not be able to feed
 *     an official pool through an adapter).
 *   - deposit made by ShieldedBatchSwap: the batch's `Delivered(batchId, i, pool, …)` that follows the deposit must name
 *     this pool, and `intents(batchId)[i].sourcePool` must be an official pool. Otherwise `rejected`.
 * Labels are only ever appended (a later denylist entry does not remove an already approved label).
 *
 * The ASP can delay or censor PRIVATE withdrawals; it can never move funds. Ragequit (the original depositor takes
 * the note back publicly) never needs the ASP.
 */
import { decodeEventLog, encodeFunctionData, encodePacked, getAddress, keccak256, parseAbi, toEventSelector, type Hex, type PublicClient } from 'viem';
import { aspRoot } from './asptree.ts';
import type { AspStore, DepositRecord, Published } from './aspstore.ts';
import { publicValue, type Logger } from './log.ts';
import type { Wallet } from './wallet.ts';

export const ASP_EVENTS_ABI = parseAbi([
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'event Withdrawn(address indexed processor, address indexed recipient, uint256 withdrawnValue, uint256 relayFee, uint256 nullifierHash, uint256 newCommitment, uint32 leafIndex, uint256 root)',
  'event ShieldedActionExecuted(address indexed adapter, uint256 amount, bytes32 dataHash)',
  'event Delivered(bytes32 indexed batchId, uint256 index, address pool, uint256 amount, bool fallbackUsed)',
]);
export const ASP_POOL_ABI = parseAbi([
  'function ASP_POSTMAN() view returns (address)',
  'function aspRoot() view returns (uint256)',
  'function setAspRoot(uint256 root, bytes32 metadata)',
]);
export const BATCH_ABI = parseAbi([
  'function intents(bytes32 id) view returns ((address sourcePool, uint256 amountIn, uint256 minAmountOut, uint256 outputPrecommitment, uint256 refundPrecommitment, uint8 state, uint256 owed, bytes32 exitCommitment)[])',
]);
export const DEPOSITED_TOPIC = toEventSelector(ASP_EVENTS_ABI[0]);

export interface RawLog {
  address: string;
  topics: readonly Hex[];
  data: Hex;
  logIndex: number;
}
export interface DepositLog {
  pool: `0x${string}`;
  depositor: `0x${string}`;
  label: bigint;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}

/** Chain access the postman needs (viemAspChain below; tests inject fakes). */
export interface AspChain {
  head(): Promise<bigint>;
  depositLogs(pools: readonly `0x${string}`[], from: bigint, to: bigint): Promise<DepositLog[]>;
  txLogs(txHash: Hex): Promise<RawLog[]>;
  blockTime(blockNumber: bigint): Promise<number>;
  batchSourcePool(batch: `0x${string}`, batchId: Hex, index: bigint): Promise<`0x${string}` | null>;
  postman(pool: `0x${string}`): Promise<`0x${string}`>;
  onchainRoot(pool: `0x${string}`): Promise<bigint>;
  /** Sends setAspRoot from the postman wallet and waits for a successful receipt. */
  publish(pool: `0x${string}`, root: bigint, metadata: Hex): Promise<Hex>;
}

export function viemAspChain(client: PublicClient, postman: Wallet | null): AspChain {
  const times = new Map<bigint, number>();
  return {
    head: () => client.getBlockNumber(),
    async depositLogs(pools, from, to) {
      const logs = await client.getLogs({ address: [...pools], event: ASP_EVENTS_ABI[0], fromBlock: from, toBlock: to, strict: true });
      return logs.map((l) => ({ pool: getAddress(l.address), depositor: getAddress(l.args.depositor), label: l.args.label, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex }));
    },
    async txLogs(txHash) {
      const r = await client.getTransactionReceipt({ hash: txHash });
      return r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex }));
    },
    async blockTime(n) {
      const hit = times.get(n);
      if (hit !== undefined) return hit;
      const b = await client.getBlock({ blockNumber: n });
      const t = Number(b.timestamp);
      if (times.size > 10_000) times.clear();
      times.set(n, t);
      return t;
    },
    async batchSourcePool(batch, batchId, index) {
      const list = await client.readContract({ address: batch, abi: BATCH_ABI, functionName: 'intents', args: [batchId] });
      const it = list[Number(index)];
      return it ? getAddress(it.sourcePool) : null;
    },
    postman: async (pool) => getAddress(await client.readContract({ address: pool, abi: ASP_POOL_ABI, functionName: 'ASP_POSTMAN' })),
    onchainRoot: (pool) => client.readContract({ address: pool, abi: ASP_POOL_ABI, functionName: 'aspRoot' }),
    async publish(pool, root, metadata) {
      if (!postman) throw new Error('no postman key configured');
      const hash = await postman.sendTx({ to: pool, data: encodeFunctionData({ abi: ASP_POOL_ABI, functionName: 'setAspRoot', args: [root, metadata] }) }, 'asp');
      const r = await postman.waitReceipt(hash);
      if (r.status !== 'success') throw new Error('setAspRoot reverted');
      return hash;
    },
  };
}

export interface AspConfig {
  /** Every official pool (classical and quantum). */
  pools: readonly `0x${string}`[];
  /** Allowlisted shielded adapters that deposit on a user's behalf (swap, send, bridge). */
  adapters: readonly `0x${string}`[];
  batchSwap: `0x${string}` | null;
  denylist: readonly `0x${string}`[];
  delayS: number;
  startBlock: bigint;
  confirmations: number;
  logRange: number;
  publishIntervalS: number;
  /** Address of the postman key (null: read-only ASP that only serves what is on chain). */
  postmanAddress: `0x${string}` | null;
  now?: () => number;
  /** When false, publishing is paused (e.g. postman balance empty). */
  canPublish?: () => boolean;
}

/** Max 200 chars (the web app's AspResponse schema). */
export function policyText(delayS: number): string {
  const d = delayS === 0 ? 'right away' : delayS % 60 === 0 ? `${delayS / 60} min after the deposit` : `${delayS} s after the deposit`;
  return `OMEGA ASP: approves deposits ${d} unless the depositor is denylisted; adapter deposits only when traced to an official pool. Ragequit never needs the ASP.`.slice(0, 200);
}

type Decision = { status: 'pending' | 'denied' | 'rejected'; reason: string };

function decode(l: RawLog) {
  try {
    return decodeEventLog({ abi: ASP_EVENTS_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]], strict: true });
  } catch {
    return null;
  }
}

/**
 * RT2-P-04 trace for a deposit whose depositor is an allowlisted adapter. Pure (tests call it directly).
 * `logs` are all logs of the deposit's transaction.
 */
export async function traceAdapterDeposit(
  dep: Pick<DepositLog, 'pool' | 'depositor' | 'logIndex'>,
  logs: readonly RawLog[],
  official: ReadonlySet<string>,
  batchSwap: string | null,
  batchSourcePool: AspChain['batchSourcePool'],
): Promise<Decision> {
  const sorted = [...logs].sort((a, b) => a.logIndex - b.logIndex);
  const depositor = dep.depositor.toLowerCase();
  if (batchSwap && depositor === batchSwap.toLowerCase()) {
    const next = sorted.find((l) => l.logIndex > dep.logIndex && l.address.toLowerCase() === depositor && decode(l)?.eventName === 'Delivered');
    const ev = next && decode(next);
    if (!ev || ev.eventName !== 'Delivered') return { status: 'rejected', reason: 'batch_untraced' };
    if (ev.args.pool.toLowerCase() !== dep.pool.toLowerCase()) return { status: 'rejected', reason: 'batch_pool_mismatch' };
    const src = await batchSourcePool(getAddress(batchSwap), ev.args.batchId, ev.args.index);
    if (!src || !official.has(src.toLowerCase())) return { status: 'rejected', reason: 'batch_source_not_official' };
    return { status: 'pending', reason: 'traced_batch' };
  }
  // Swap / send / bridge adapters: the enclosing withdrawal is the nearest Withdrawn(recipient = adapter) before it.
  let enclosing: RawLog | null = null;
  for (const l of sorted) {
    if (l.logIndex >= dep.logIndex) break;
    const ev = decode(l);
    if (ev?.eventName === 'Withdrawn' && ev.args.recipient.toLowerCase() === depositor) enclosing = l;
  }
  if (!enclosing) return { status: 'rejected', reason: 'adapter_untraced' };
  const src = enclosing.address.toLowerCase();
  if (!official.has(src)) return { status: 'rejected', reason: 'adapter_source_not_official' };
  const closed = sorted.some((l) => {
    if (l.logIndex <= dep.logIndex || l.address.toLowerCase() !== src) return false;
    const ev = decode(l);
    return ev?.eventName === 'ShieldedActionExecuted' && ev.args.adapter.toLowerCase() === depositor;
  });
  if (!closed) return { status: 'rejected', reason: 'adapter_action_unconfirmed' };
  return { status: 'pending', reason: 'traced_adapter' };
}

export interface AspPoolHealth {
  pool: string;
  postmanOk: boolean | null;
  published: Published | null;
  counts: Record<'pending' | 'approved' | 'denied' | 'rejected', number>;
}

export function createAsp(cfg: AspConfig, chain: AspChain, store: AspStore, log: Logger) {
  const now = cfg.now ?? Date.now;
  const pools = cfg.pools.map((p) => getAddress(p));
  const official = new Set(pools.map((p) => p.toLowerCase()));
  const adapters = new Set(cfg.adapters.map((a) => a.toLowerCase()));
  if (cfg.batchSwap) adapters.add(cfg.batchSwap.toLowerCase());
  const deny = new Set(cfg.denylist.map((a) => a.toLowerCase()));
  const postmanOk = new Map<string, boolean>();
  const lastPublishAt = new Map<string, number>();
  const rootMemo = new Map<string, { count: number; root: bigint }>();
  const snapMemo = new Map<string, { count: number; body: { pool: string; root: string; labels: string[]; policy: string } }>();
  const policy = policyText(cfg.delayS);
  let range = BigInt(Math.max(1, cfg.logRange));
  let lastTickOk: number | null = null;
  let lastError: string | null = null;

  function rootOf(pool: string, labels: string[]): bigint {
    const m = rootMemo.get(pool);
    if (m && m.count === labels.length) return m.root;
    const r = aspRoot(labels.map((x) => BigInt(x)));
    rootMemo.set(pool, { count: labels.length, root: r });
    return r;
  }

  async function decide(d: DepositLog): Promise<Decision> {
    const who = d.depositor.toLowerCase();
    if (deny.has(who)) return { status: 'denied', reason: 'denylisted' };
    if (!adapters.has(who)) return { status: 'pending', reason: 'direct' };
    const logs = await chain.txLogs(d.txHash);
    return traceAdapterDeposit(d, logs, official, cfg.batchSwap, chain.batchSourcePool);
  }

  async function ingest(): Promise<void> {
    const head = (await chain.head()) - BigInt(cfg.confirmations);
    let from = (store.getCursor() ?? cfg.startBlock - 1n) + 1n;
    while (from <= head) {
      const to = from + range - 1n < head ? from + range - 1n : head;
      let logs: DepositLog[];
      try {
        logs = await chain.depositLogs(pools, from, to);
      } catch (e) {
        if (range > 1_000n) {
          range /= 2n; // provider refused the range: shrink and retry next tick
          log('asp_log_range_shrunk', { range: Number(range) });
        }
        throw e;
      }
      logs.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
      for (const d of logs) {
        const dec = await decide(d);
        const rec: DepositRecord = {
          pool: d.pool.toLowerCase(),
          label: d.label.toString(),
          depositor: d.depositor,
          txHash: d.txHash,
          blockNumber: Number(d.blockNumber),
          logIndex: d.logIndex,
          blockTime: await chain.blockTime(d.blockNumber),
          status: dec.status,
          reason: dec.reason,
          seq: null,
        };
        if (store.addDeposit(rec) && dec.status !== 'pending') log('asp_deposit_refused', { reason: dec.reason });
      }
      store.setCursor(to);
      from = to + 1n;
    }
  }

  function promote(): Set<string> {
    const changed = new Set<string>();
    const t = Math.floor(now() / 1000);
    for (const d of store.pending()) {
      if (deny.has(d.depositor.toLowerCase())) {
        store.setStatus(d.pool, d.label, 'denied', 'denylisted');
        continue;
      }
      if (cfg.delayS > 0 && d.blockTime + cfg.delayS > t) continue; // delay 0 = at once (block times may run ahead of this clock)
      store.approve(d.pool, d.label);
      changed.add(d.pool);
    }
    return changed;
  }

  async function publishAll(): Promise<void> {
    if (!cfg.postmanAddress) return;
    let failed: Error | null = null;
    for (const pool of pools) {
      try {
        await publishPool(pool);
      } catch (e) {
        failed = e as Error; // one broken pool must not stop the others
        log('asp_publish_failed', { pool: publicValue(pool), error: (e as Error).name, detail: String((e as Error).message ?? '').slice(0, 160) });
      }
    }
    if (failed) throw failed;
  }

  async function publishPool(pool: `0x${string}`): Promise<void> {
    if (!cfg.postmanAddress) return;
    const key = pool.toLowerCase();
    if (!postmanOk.has(key)) {
      const p = await chain.postman(pool);
      const ok = p.toLowerCase() === cfg.postmanAddress.toLowerCase();
      postmanOk.set(key, ok);
      if (!ok) log('asp_postman_mismatch', { pool: publicValue(pool), postman: publicValue(p) });
    }
    if (!postmanOk.get(key)) return;
    const labels = store.approvedLabels(key);
    if (labels.length === 0) return;
    const root = rootOf(key, labels);
    const onchain = await chain.onchainRoot(pool);
    const pub = store.getPublished(key);
    if (onchain === root) {
      if (!pub || pub.count !== labels.length || pub.root !== root.toString()) store.setPublished(key, { root: root.toString(), count: labels.length, txHash: pub?.txHash ?? null, at: now() });
      return;
    }
    if (cfg.canPublish && !cfg.canPublish()) return;
    const last = lastPublishAt.get(key) ?? -Infinity;
    if (now() - last < cfg.publishIntervalS * 1000) return;
    lastPublishAt.set(key, now());
    const metadata = keccak256(encodePacked(['string', 'uint256'], ['omega-asp-v1', BigInt(labels.length)]));
    const txHash = await chain.publish(pool, root, metadata);
    store.setPublished(key, { root: root.toString(), count: labels.length, txHash, at: now() });
    log('asp_root_published', { pool: publicValue(pool), count: labels.length });
  }

  let current: Promise<void> | null = null;
  /** One pass: ingest new deposits, promote due ones, publish changed roots. Concurrent calls share the pass. */
  function tick(): Promise<void> {
    if (current) return current;
    current = (async () => {
      try {
        await ingest();
        promote();
        await publishAll();
        lastTickOk = now();
        lastError = null;
      } catch (e) {
        lastError = (e as Error).name || 'error';
        log('asp_tick_failed', { error: lastError, detail: String((e as Error).message ?? '').slice(0, 160) });
      } finally {
        current = null;
      }
    })();
    return current;
  }

  /** The published set for /v1/asp, or null when the pool is not an official pool. */
  function snapshot(poolRaw: string): { pool: string; root: string; labels: string[]; policy: string } | null {
    let pool: string;
    try {
      pool = getAddress(poolRaw);
    } catch {
      return null;
    }
    const key = pool.toLowerCase();
    if (!official.has(key)) return null;
    const pub = store.getPublished(key);
    const count = pub?.count ?? 0;
    const memo = snapMemo.get(key);
    if (memo && memo.count === count && memo.body.root === (pub?.root ?? '0')) return memo.body;
    const body = { pool, root: pub?.root ?? '0', labels: store.approvedLabels(key).slice(0, count), policy };
    snapMemo.set(key, { count, body });
    return body;
  }

  function health(): { lastTickOk: string | null; lastError: string | null; cursor: string | null; pools: AspPoolHealth[] } {
    return {
      lastTickOk: lastTickOk === null ? null : new Date(lastTickOk).toISOString(),
      lastError,
      cursor: store.getCursor()?.toString() ?? null,
      pools: pools.map((p) => ({ pool: p, postmanOk: postmanOk.get(p.toLowerCase()) ?? null, published: store.getPublished(p.toLowerCase()), counts: store.counts(p.toLowerCase()) })),
    };
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    tick,
    snapshot,
    health,
    policy,
    start(intervalMs: number) {
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
export type Asp = ReturnType<typeof createAsp>;
