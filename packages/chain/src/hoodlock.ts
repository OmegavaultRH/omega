/**
 * HoodLock (RobinhoodLocker) read-only adapter. Typed and versioned.
 *
 * Semantics from reference/RobinhoodLocker.sol that matter:
 * - `locksByOwner(o)` is append-only: ids stay listed under a previous owner after
 *   `transferLockOwnership`, and an id can be listed twice under an owner it returned to.
 *   `getOwnedLocks` therefore re-reads `getLock(id)` and keeps only ids whose current `owner == o`,
 *   de-duplicated, and reports withdrawn locks separately.
 * - There is no historical balance API; history must be reconstructed from events (see `readHoodLockEvents`).
 * - Omega never writes to HoodLock from this adapter.
 */
import { decodeEventLog, getAddress, type Hex, type Log } from 'viem';
import { HOODLOCK_ABI } from './abi/hoodlock.ts';
import { finalizedCutoff, type ReadClient } from './read.ts';

export const HOODLOCK_ADAPTER_VERSION = '1.0.0' as const;

export const HOODLOCK_DEPLOYMENTS: Readonly<Record<number, { address: `0x${string}`; contract: 'RobinhoodLocker'; abiVersion: '1' }>> = {
  4663: { address: '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', contract: 'RobinhoodLocker', abiVersion: '1' },
};

export interface HoodLock {
  id: bigint;
  owner: `0x${string}`;
  token: `0x${string}`;
  amount: bigint;
  unlockTime: bigint;
  withdrawn: boolean;
}

export interface HoodLockAdapter {
  version: typeof HOODLOCK_ADAPTER_VERSION;
  chainId: number;
  address: `0x${string}`;
  getLock(id: bigint, blockNumber?: bigint): Promise<HoodLock>;
  totalLocks(blockNumber?: bigint): Promise<bigint>;
  fee(blockNumber?: bigint): Promise<bigint>;
  admin(blockNumber?: bigint): Promise<`0x${string}`>;
  feeCollector(blockNumber?: bigint): Promise<`0x${string}`>;
  /** Raw contract view; includes stale ids. Prefer `getOwnedLocks`. */
  locksByOwnerRaw(owner: `0x${string}`, blockNumber?: bigint): Promise<readonly bigint[]>;
  getOwnedLocks(owner: `0x${string}`, opts?: { blockNumber?: bigint; includeWithdrawn?: boolean }): Promise<OwnedLocks>;
  locksByToken(token: `0x${string}`, blockNumber?: bigint): Promise<readonly bigint[]>;
}

export interface OwnedLocks {
  owner: `0x${string}`;
  blockNumber: bigint;
  active: HoodLock[];
  withdrawn: HoodLock[];
  /** Ids listed by `locksByOwner` but currently owned by someone else (transferred away). */
  staleIds: bigint[];
  duplicateIds: bigint[];
}

export function createHoodLockAdapter(rc: ReadClient, address?: `0x${string}`): HoodLockAdapter {
  const dep = HOODLOCK_DEPLOYMENTS[rc.chain.id];
  const addr = (address ?? dep?.address)?.toLowerCase() as `0x${string}` | undefined;
  if (!addr) throw new Error(`no HoodLock deployment known for chain ${rc.chain.id}`);
  const c = rc.client;
  const base = { address: addr, abi: HOODLOCK_ABI } as const;
  const at = (blockNumber?: bigint) => (blockNumber !== undefined ? { blockNumber } : {});

  const getLock = async (id: bigint, blockNumber?: bigint): Promise<HoodLock> => {
    const l = await c.readContract({ ...base, functionName: 'getLock', args: [id], ...at(blockNumber) });
    return { id, owner: l.owner.toLowerCase() as `0x${string}`, token: l.token.toLowerCase() as `0x${string}`, amount: l.amount, unlockTime: l.unlockTime, withdrawn: l.withdrawn };
  };

  return {
    version: HOODLOCK_ADAPTER_VERSION,
    chainId: rc.chain.id,
    address: addr,
    getLock,
    totalLocks: (b) => c.readContract({ ...base, functionName: 'totalLocks', ...at(b) }),
    fee: (b) => c.readContract({ ...base, functionName: 'fee', ...at(b) }),
    admin: async (b) => (await c.readContract({ ...base, functionName: 'admin', ...at(b) })).toLowerCase() as `0x${string}`,
    feeCollector: async (b) => (await c.readContract({ ...base, functionName: 'feeCollector', ...at(b) })).toLowerCase() as `0x${string}`,
    locksByOwnerRaw: (o, b) => c.readContract({ ...base, functionName: 'locksByOwner', args: [getAddress(o)], ...at(b) }),
    locksByToken: (t, b) => c.readContract({ ...base, functionName: 'locksByToken', args: [getAddress(t)], ...at(b) }),
    async getOwnedLocks(owner, opts = {}) {
      // Pin every read to one block so the result is internally consistent.
      const blockNumber = opts.blockNumber ?? (await c.getBlockNumber());
      const ids = await c.readContract({ ...base, functionName: 'locksByOwner', args: [getAddress(owner)], blockNumber });
      const locks = await Promise.all([...new Set(ids)].map((id) => getLock(id, blockNumber)));
      return filterOwnedLocks(owner, ids, locks, blockNumber, opts.includeWithdrawn ?? true);
    },
  };
}

/** Pure stale-ownership filter (exported for tests and indexers). */
export function filterOwnedLocks(
  owner: `0x${string}`,
  listedIds: readonly bigint[],
  locks: readonly HoodLock[],
  blockNumber: bigint,
  includeWithdrawn = true,
): OwnedLocks {
  const o = owner.toLowerCase();
  const seen = new Set<bigint>();
  const duplicateIds: bigint[] = [];
  for (const id of listedIds) {
    if (seen.has(id)) duplicateIds.push(id);
    seen.add(id);
  }
  const byId = new Map(locks.map((l) => [l.id, l]));
  const active: HoodLock[] = [];
  const withdrawn: HoodLock[] = [];
  const staleIds: bigint[] = [];
  for (const id of seen) {
    const l = byId.get(id);
    if (!l || l.owner.toLowerCase() !== o) {
      staleIds.push(id);
      continue;
    }
    if (l.withdrawn) {
      if (includeWithdrawn) withdrawn.push(l);
    } else active.push(l);
  }
  return { owner: o as `0x${string}`, blockNumber, active, withdrawn, staleIds, duplicateIds };
}

// ---- events ----
export type HoodLockEvent =
  | { type: 'Locked'; id: bigint; owner: `0x${string}`; token: `0x${string}`; amount: bigint; unlockTime: bigint; meta: EventMeta }
  | { type: 'Withdrawn'; id: bigint; owner: `0x${string}`; amount: bigint; meta: EventMeta }
  | { type: 'Extended'; id: bigint; newUnlockTime: bigint; meta: EventMeta }
  | { type: 'LockOwnershipTransferred'; id: bigint; from: `0x${string}`; to: `0x${string}`; meta: EventMeta }
  | { type: 'FeeChanged'; fee: bigint; meta: EventMeta };

export interface EventMeta {
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
}

export function decodeHoodLockLog(log: Pick<Log, 'data' | 'topics' | 'blockNumber' | 'blockHash' | 'transactionHash' | 'logIndex'>): HoodLockEvent | undefined {
  let d;
  try {
    d = decodeEventLog({ abi: HOODLOCK_ABI, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
  } catch {
    return undefined;
  }
  if (log.blockNumber == null || log.blockHash == null || log.transactionHash == null || log.logIndex == null) return undefined;
  const meta: EventMeta = { blockNumber: log.blockNumber, blockHash: log.blockHash, transactionHash: log.transactionHash, logIndex: log.logIndex };
  const lc = (a: string) => a.toLowerCase() as `0x${string}`;
  switch (d.eventName) {
    case 'Locked':
      return { type: 'Locked', id: d.args.id, owner: lc(d.args.owner), token: lc(d.args.token), amount: d.args.amount, unlockTime: d.args.unlockTime, meta };
    case 'Withdrawn':
      return { type: 'Withdrawn', id: d.args.id, owner: lc(d.args.owner), amount: d.args.amount, meta };
    case 'Extended':
      return { type: 'Extended', id: d.args.id, newUnlockTime: d.args.newUnlockTime, meta };
    case 'LockOwnershipTransferred':
      return { type: 'LockOwnershipTransferred', id: d.args.id, from: lc(d.args.from), to: lc(d.args.to), meta };
    case 'FeeChanged':
      return { type: 'FeeChanged', fee: d.args.fee, meta };
  }
  return undefined;
}

export interface EventReadOptions {
  fromBlock: bigint;
  /** Upper bound; clamped to the finalized cutoff unless `allowUnfinalized`. */
  toBlock?: bigint;
  /** Max blocks per eth_getLogs request. */
  pageSize?: bigint;
  /** Hard cap on pages to keep reads bounded. */
  maxPages?: number;
  allowUnfinalized?: boolean;
  /** Called after each page, e.g. to persist a checkpoint. */
  onPage?: (p: { fromBlock: bigint; toBlock: bigint; events: number }) => void;
}

export interface EventReadResult {
  events: HoodLockEvent[];
  fromBlock: bigint;
  /** Last block fully scanned (inclusive). Resume from `scannedTo + 1`. */
  scannedTo: bigint;
  cutoff: { block: bigint; source: 'finalized_tag' | 'depth_fallback' | 'explicit' };
  complete: boolean;
  pages: number;
}

/**
 * Page through HoodLock logs. By default never reads past the finalized block so indexed data does not need
 * reorg rollback; callers that opt into unfinalized data must handle reorgs (compare blockHash on re-read).
 */
export async function readHoodLockEvents(rc: ReadClient, opts: EventReadOptions, address?: `0x${string}`): Promise<EventReadResult> {
  const addr = (address ?? HOODLOCK_DEPLOYMENTS[rc.chain.id]?.address) as `0x${string}` | undefined;
  if (!addr) throw new Error(`no HoodLock deployment known for chain ${rc.chain.id}`);
  const pageSize = opts.pageSize ?? 50_000n;
  if (pageSize <= 0n) throw new Error('pageSize must be positive');
  const maxPages = opts.maxPages ?? 100;
  let cutoff: EventReadResult['cutoff'];
  if (opts.allowUnfinalized) {
    const latest = await rc.client.getBlockNumber();
    cutoff = { block: opts.toBlock !== undefined && opts.toBlock < latest ? opts.toBlock : latest, source: 'explicit' };
  } else {
    const f = await finalizedCutoff(rc);
    cutoff = { block: opts.toBlock !== undefined && opts.toBlock < f.block ? opts.toBlock : f.block, source: f.source };
  }
  const events: HoodLockEvent[] = [];
  let from = opts.fromBlock;
  let pages = 0;
  let scannedTo = opts.fromBlock - 1n;
  while (from <= cutoff.block && pages < maxPages) {
    const to = from + pageSize - 1n < cutoff.block ? from + pageSize - 1n : cutoff.block;
    const logs = await rc.client.getLogs({ address: addr, fromBlock: from, toBlock: to });
    let n = 0;
    for (const log of logs) {
      const e = decodeHoodLockLog(log);
      if (e) {
        events.push(e);
        n++;
      }
    }
    pages++;
    scannedTo = to;
    opts.onPage?.({ fromBlock: from, toBlock: to, events: n });
    from = to + 1n;
  }
  events.sort((a, b) => (a.meta.blockNumber === b.meta.blockNumber ? a.meta.logIndex - b.meta.logIndex : a.meta.blockNumber < b.meta.blockNumber ? -1 : 1));
  return { events, fromBlock: opts.fromBlock, scannedTo, cutoff, complete: scannedTo >= cutoff.block, pages };
}

/**
 * Replay events into current lock state (owner, amount, unlockTime, withdrawn). Useful for eligibility
 * reconstruction and for cross-checking `getLock` reads.
 */
export function replayHoodLockEvents(events: readonly HoodLockEvent[], initial: ReadonlyMap<bigint, HoodLock> = new Map()): Map<bigint, HoodLock> {
  const state = new Map(initial);
  for (const e of events) {
    switch (e.type) {
      case 'Locked':
        state.set(e.id, { id: e.id, owner: e.owner, token: e.token, amount: e.amount, unlockTime: e.unlockTime, withdrawn: false });
        break;
      case 'Withdrawn': {
        const l = state.get(e.id);
        if (l) state.set(e.id, { ...l, withdrawn: true });
        break;
      }
      case 'Extended': {
        const l = state.get(e.id);
        if (l) state.set(e.id, { ...l, unlockTime: e.newUnlockTime });
        break;
      }
      case 'LockOwnershipTransferred': {
        const l = state.get(e.id);
        if (l) state.set(e.id, { ...l, owner: e.to });
        break;
      }
      case 'FeeChanged':
        break;
    }
  }
  return state;
}
