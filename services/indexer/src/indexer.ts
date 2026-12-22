/**
 * Deterministic, idempotent, reorg-aware log ingestion.
 *
 * - Event key: (chainId, blockHash, txHash, logIndex) — INSERT OR IGNORE, so re-reading any range is harmless.
 * - Cutoff: the `finalized` block tag (default) or `latest - confirmations`. Never reads past the cutoff.
 * - Reorg detection: before each page, the header of the first new block must have parentHash == stored hash of
 *   the previous block (parent-hash check), and the highest stored block must still be canonical. On mismatch the
 *   indexer walks back over stored headers inside `reorgWindow` to the last common ancestor and rolls back every
 *   event, header and checkpoint above it (one transaction), then re-ingests.
 * - Checkpoints advance only after a page (logs + headers) is committed atomically, so there are no gaps.
 * - RPC: polite token bucket + backoff (rpc.ts); range errors and timeouts halve the page size, sustained success
 *   doubles it up to `maxPageSize`.
 * - Backfill: a source added with a lower start block pulls the shared frontier back; already-stored events are
 *   ignored as duplicates.
 */
import type { Hex } from 'viem';
import { tx, startJob, finishJob, type Db } from './db.ts';
import { classifyRpcError, errorText, type BlockHeader, type IndexerRpc, type RawLog } from './rpc.ts';
import { decodeLog, hasEventTopic, type ContractName } from './decode.ts';
import { redactError } from './redact.ts';

export interface SourceConfig {
  id: string;
  chainId: number;
  address: Hex;
  contract: ContractName;
  /** 'agents': Omega agent wallet factories and the v2 wallets they created (config.ts agentWallet*Sources). */
  kind: 'hoodlock' | 'economics' | 'agents';
  startBlock: bigint;
  external?: boolean;
}

export interface IndexerOptions {
  db: Db;
  rpc: IndexerRpc;
  chainId: number;
  sources: SourceConfig[];
  cutoff?: 'finalized' | 'latest';
  /** Only for cutoff 'latest'. */
  confirmations?: bigint;
  /** Opt-in fallback depth if the node does not answer the finalized tag. Unset (default): the run fails
   *  with `no_finalized` instead of silently indexing a less final head. The source used is persisted. */
  finalizedFallbackDepth?: bigint;
  pageSize?: bigint;
  minPageSize?: bigint;
  maxPageSize?: bigint;
  reorgWindow?: bigint;
  /** Bound on getLogs pages per run. */
  maxPages?: number;
  /** Optional absolute upper bound (bounded backfill). */
  toBlock?: bigint;
  /** 'every_page' (default for latest) or 'first_page' (default for finalized). */
  parentCheck?: 'every_page' | 'first_page';
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  jobName?: string;
  /**
   * Use `blockTimestamp` from logs instead of fetching headers. Default false: Robinhood Chain's public RPC
   * (Nitro) returns `blockTimestamp: "0x0"` in eth_getLogs (observed 2026-12-14), so it is not trusted. Zero
   * values are always ignored.
   */
  trustLogTimestamps?: boolean;
  /** Retries of an inconsistent page (hash mismatch, concurrent checkpoint change) before failing. Default 5. */
  maxPageRetries?: number;
  /** Rollbacks per run before failing with `reorg_storm`. Default 8. */
  maxReorgsPerRun?: number;
  /**
   * Independent second provider (threat model G-R1). When set, the run refuses to advance unless the witness
   * reports the same chain, a finalized head at or above the cutoff (the cutoff is capped to the witness's), the
   * same header hash at the cutoff and at every page end, and (unless `witnessLogs` is false) the same set of logs
   * per page. A provider that lies alone can then stall indexing but cannot write a false view. Two colluding or
   * identically wrong providers are still trusted.
   */
  witness?: IndexerRpc;
  /** Compare every page's logs against the witness. Default true when a witness is set (doubles getLogs cost). */
  witnessLogs?: boolean;
  /**
   * Most addresses in one eth_getLogs (default 500). Vault and agent wallet factories are permissionless, so the
   * discovered source list grows with anyone's spending; past a provider's limit one big address list failed every
   * page and stalled the whole chain's index (red team IDX-13). Larger lists are split into several queries.
   */
  maxAddressesPerQuery?: number;
}

export interface RunResult {
  chainId: number;
  head: bigint;
  headSource: 'finalized_tag' | 'depth_fallback' | 'latest_minus_confirmations';
  fromBlock: bigint | null;
  scannedTo: bigint | null;
  pages: number;
  logs: number;
  inserted: number;
  duplicates: number;
  undecoded: number;
  reorgs: number;
  pageSizeEnd: bigint;
  complete: boolean;
  /** 'none' | 'headers' | 'headers_and_logs': what an independent witness provider confirmed for this run. */
  witness: 'none' | 'headers' | 'headers_and_logs';
}

export type IndexerErrorCode = 'chain_mismatch' | 'no_head' | 'no_finalized' | 'deep_reorg' | 'page_too_small' | 'inconsistent_page' | 'reorg_storm' | 'witness_mismatch' | 'witness_unavailable';

export class IndexerError extends Error {
  readonly code: IndexerErrorCode;
  constructor(code: IndexerErrorCode, message: string) {
    super(message);
    this.name = 'IndexerError';
    this.code = code;
  }
}

const lc = (s: string) => s.toLowerCase() as Hex;

/** eth_getLogs over `addresses`, at most `chunk` addresses per query, results concatenated. */
export async function getLogsChunked(rpc: IndexerRpc, addresses: readonly Hex[], fromBlock: bigint, toBlock: bigint, chunk: number): Promise<RawLog[]> {
  if (addresses.length <= chunk) return rpc.getLogs({ address: addresses.length === 1 ? addresses[0]! : [...addresses], fromBlock, toBlock });
  const out: RawLog[] = [];
  for (let i = 0; i < addresses.length; i += chunk) {
    const part = addresses.slice(i, i + chunk);
    out.push(...(await rpc.getLogs({ address: part.length === 1 ? part[0]! : part, fromBlock, toBlock })));
  }
  return out.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

export function registerSources(db: Db, sources: readonly SourceConfig[]): void {
  const get = db.prepare('SELECT start_block FROM sources WHERE id = ?');
  const ins = db.prepare(`INSERT INTO sources (id, chain_id, address, contract, kind, start_block, external) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const setStart = db.prepare('UPDATE sources SET start_block = ? WHERE id = ?');
  const cp = db.prepare(`INSERT INTO checkpoints (source_id, block_number, block_hash, head_block, updated_at) VALUES (?, ?, '', NULL, ?)`);
  const lower = db.prepare(`UPDATE checkpoints SET block_number = ?, block_hash = '', updated_at = ? WHERE source_id = ?`);
  tx(db, () => {
    for (const s of sources) {
      const start = Number(s.startBlock);
      const existing = get.get(s.id) as { start_block: number } | undefined;
      const now = new Date().toISOString();
      if (!existing) {
        ins.run(s.id, s.chainId, lc(s.address), s.contract, s.kind, start, s.external ? 1 : 0);
        cp.run(s.id, start - 1, now);
      } else if (start < existing.start_block) {
        // Backfill: an earlier start block pulls the checkpoint back; stored events are kept (dedup by key).
        setStart.run(start, s.id);
        lower.run(start - 1, now, s.id);
      }
    }
  });
}

interface CheckpointRow {
  source_id: string;
  block_number: number;
  block_hash: string;
}

function checkpoints(db: Db, ids: string[]): Map<string, CheckpointRow> {
  const rows = db.prepare(`SELECT source_id, block_number, block_hash FROM checkpoints`).all() as unknown as CheckpointRow[];
  return new Map(rows.filter((r) => ids.includes(r.source_id)).map((r) => [r.source_id, r]));
}

function storedBlock(db: Db, chainId: number, n: bigint): { hash: string; parent_hash: string } | undefined {
  return db.prepare('SELECT hash, parent_hash FROM blocks WHERE chain_id = ? AND number = ?').get(chainId, Number(n)) as
    | { hash: string; parent_hash: string }
    | undefined;
}

export async function resolveHead(
  rpc: IndexerRpc,
  o: Pick<IndexerOptions, 'cutoff' | 'confirmations' | 'finalizedFallbackDepth'>,
): Promise<{ head: bigint; source: RunResult['headSource'] }> {
  if ((o.cutoff ?? 'finalized') === 'finalized') {
    // Only a node that rejects the tag (fatal, e.g. invalid argument) counts as "unsupported". Rate limits,
    // timeouts and transient errors propagate, so they can never silently downgrade the cutoff.
    const f = await rpc.getBlock('finalized').catch((e: unknown) => {
      if (classifyRpcError(e) === 'fatal') return null;
      throw e;
    });
    if (f) return { head: f.number, source: 'finalized_tag' };
    if (o.finalizedFallbackDepth === undefined) {
      throw new IndexerError('no_finalized', 'RPC did not answer the finalized block tag; refusing to index a less final head (set finalizedFallbackDepth to opt in)');
    }
    const l = await rpc.getBlock('latest');
    if (!l) throw new IndexerError('no_head', 'RPC returned no latest block');
    const d = o.finalizedFallbackDepth;
    return { head: l.number > d ? l.number - d : 0n, source: 'depth_fallback' };
  }
  const l = await rpc.getBlock('latest');
  if (!l) throw new IndexerError('no_head', 'RPC returned no latest block');
  const c = o.confirmations ?? 0n;
  return { head: l.number > c ? l.number - c : 0n, source: 'latest_minus_confirmations' };
}

/** Delete everything above `ancestor` for a chain. Returns number of events removed. */
export function rollbackTo(db: Db, chainId: number, ancestor: bigint, info?: { checkpointBlock: bigint; oldHash: string; newHash: string }): number {
  return tx(db, () => {
    const a = Number(ancestor);
    const removed = Number(db.prepare('DELETE FROM events WHERE chain_id = ? AND block_number > ?').run(chainId, a).changes);
    db.prepare('DELETE FROM blocks WHERE chain_id = ? AND number > ?').run(chainId, a);
    const anc = db.prepare('SELECT hash FROM blocks WHERE chain_id = ? AND number = ?').get(chainId, a) as { hash: string } | undefined;
    db.prepare(
      `UPDATE checkpoints SET block_number = ?, block_hash = ?, updated_at = ?
       WHERE block_number > ? AND source_id IN (SELECT id FROM sources WHERE chain_id = ?)`,
    ).run(a, anc?.hash ?? '', new Date().toISOString(), a, chainId);
    // Settlement snapshots computed over rolled-back blocks are no longer reproducible from canonical data.
    db.prepare(`UPDATE epoch_snapshots SET status = 'superseded' WHERE chain_id = ? AND to_block > ? AND status != 'superseded'`).run(chainId, a);
    if (info) {
      db.prepare(
        'INSERT INTO reorgs (chain_id, detected_at, checkpoint_block, ancestor_block, old_hash, new_hash, events_removed) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(chainId, new Date().toISOString(), Number(info.checkpointBlock), a, info.oldHash, info.newHash, removed);
    }
    return removed;
  });
}

/**
 * Walk stored headers downward (within `window` blocks of `fromBlock`) and return the highest one that is still
 * canonical. Throws `deep_reorg` if none is.
 */
async function findAncestor(db: Db, rpc: IndexerRpc, chainId: number, fromBlock: bigint, window: bigint): Promise<bigint> {
  const floor = fromBlock > window ? fromBlock - window : 0n;
  const rows = db
    .prepare('SELECT number, hash FROM blocks WHERE chain_id = ? AND number <= ? AND number >= ? ORDER BY number DESC')
    .all(chainId, Number(fromBlock), Number(floor)) as { number: number; hash: string }[];
  for (const r of rows) {
    const h = await rpc.getBlock(BigInt(r.number));
    // A missing header is not evidence of a reorg (lagging / load-balanced node): never delete data on absence.
    if (!h) throw new IndexerError('no_head', `block ${r.number} not available from RPC while searching for a common ancestor`);
    if (lc(h.hash) === r.hash) return BigInt(r.number);
  }
  // No stored header in the window survived. If nothing is stored below `floor`, the floor itself is a safe
  // conservative restart point only when no events exist below it either — otherwise refuse (needs operator).
  const below = db.prepare('SELECT COUNT(*) AS n FROM blocks WHERE chain_id = ? AND number < ?').get(chainId, Number(floor)) as { n: number };
  if (Number(below.n) === 0) return floor > 0n ? floor - 1n : 0n;
  throw new IndexerError('deep_reorg', `no canonical ancestor within ${window} blocks of ${fromBlock}`);
}

async function detectAndRollback(db: Db, rpc: IndexerRpc, chainId: number, window: bigint, log: NonNullable<IndexerOptions['log']>): Promise<number> {
  // Highest stored header must still be canonical.
  const top = db.prepare('SELECT number, hash FROM blocks WHERE chain_id = ? ORDER BY number DESC LIMIT 1').get(chainId) as
    | { number: number; hash: string }
    | undefined;
  if (!top) return 0;
  const h = await rpc.getBlock(BigInt(top.number));
  if (h && lc(h.hash) === top.hash) return 0;
  let start = BigInt(top.number) - 1n;
  if (!h) {
    // A missing header alone is not proof of a reorg: a lagging / load-balanced backend also lacks it. Delete data
    // only if the node's chain is shorter AND it contradicts a stored header at or below its own head.
    const lagging = new IndexerError('no_head', `stored block ${top.number} not available from RPC (lagging node?); refusing to treat a missing header as a reorg`);
    const latest = await rpc.getBlock('latest');
    if (!latest || latest.number >= BigInt(top.number)) throw lagging;
    const below = db.prepare('SELECT number, hash FROM blocks WHERE chain_id = ? AND number <= ? ORDER BY number DESC LIMIT 1').get(chainId, Number(latest.number)) as
      | { number: number; hash: string }
      | undefined;
    if (!below) throw lagging;
    const hb = await rpc.getBlock(BigInt(below.number));
    if (!hb || lc(hb.hash) === below.hash) throw lagging;
    start = BigInt(below.number);
  }
  const ancestor = await findAncestor(db, rpc, chainId, start, window);
  const removed = rollbackTo(db, chainId, ancestor, { checkpointBlock: BigInt(top.number), oldHash: top.hash, newHash: h ? lc(h.hash) : 'missing' });
  log('reorg detected; rolled back', { chainId, checkpoint: top.number, ancestor: ancestor.toString(), removed });
  return 1;
}

export async function runIndexer(o: IndexerOptions): Promise<RunResult> {
  const log = o.log ?? (() => {});
  const jobId = startJob(o.db, o.jobName ?? `indexer:${o.chainId}`);
  try {
    const r = await runIndexerInner(o, log);
    o.db
      .prepare(`UPDATE checkpoints SET head_block = ?, head_source = ? WHERE source_id IN (SELECT id FROM sources WHERE chain_id = ?)`)
      .run(Number(r.head), r.headSource, o.chainId);
    finishJob(o.db, jobId, 'ok', r);
    return r;
  } catch (e) {
    finishJob(o.db, jobId, 'error', undefined, redactError(e));
    throw e;
  }
}

async function runIndexerInner(o: IndexerOptions, log: NonNullable<IndexerOptions['log']>): Promise<RunResult> {
  const { db, rpc, chainId } = o;
  const rpcChain = await rpc.chainId();
  if (rpcChain !== chainId) throw new IndexerError('chain_mismatch', `RPC reports chain ${rpcChain}, expected ${chainId}`);
  const witness = o.witness;
  const witnessLogs = witness !== undefined && o.witnessLogs !== false;
  if (witness) {
    const wc = await witness.chainId();
    if (wc !== chainId) throw new IndexerError('witness_mismatch', `[witness_mismatch] witness RPC reports chain ${wc}, expected ${chainId}`);
  }
  const sources = o.sources.filter((s) => s.chainId === chainId);
  registerSources(db, sources);
  const window = o.reorgWindow ?? 128n;
  const cutoffMode = o.cutoff ?? 'finalized';
  const parentCheck = o.parentCheck ?? (cutoffMode === 'latest' ? 'every_page' : 'first_page');
  const minPage = o.minPageSize ?? 1n;
  let maxPage = o.maxPageSize ?? 1_000_000n;
  let pageSize = o.pageSize ?? 10_000n;
  const maxPages = o.maxPages ?? Number.MAX_SAFE_INTEGER;

  let reorgs = await detectAndRollback(db, rpc, chainId, window, log);
  const { head: primaryHead, source: headSource } = await resolveHead(rpc, o);
  if (primaryHead > BigInt(Number.MAX_SAFE_INTEGER)) throw new IndexerError('no_head', `implausible head ${primaryHead} from RPC`);
  let rawHead = primaryHead;
  if (witness) {
    // The witness must also consider the cutoff final (or confirmed); a lagging witness caps the cutoff.
    const { head: wHead } = await resolveHead(witness, o).catch((e: unknown) => {
      throw e instanceof IndexerError ? new IndexerError('witness_unavailable', `witness: ${e.message}`) : e;
    });
    if (wHead < rawHead) rawHead = wHead;
  }
  const head = o.toBlock !== undefined && o.toBlock < rawHead ? o.toBlock : rawHead;
  /** Both providers must return the same header hash for `n`. */
  const witnessHeader = async (n: bigint, primaryHash: Hex) => {
    if (!witness) return;
    const w = await witness.getBlock(n);
    if (!w) throw new IndexerError('witness_unavailable', `witness has no block ${n}`);
    if (lc(w.hash) !== lc(primaryHash)) throw new IndexerError('witness_mismatch', `[witness_mismatch] providers disagree on block ${n}: ${lc(primaryHash)} vs witness ${lc(w.hash)}`);
  };
  if (witness && head > 0n) {
    const ph = await rpc.getBlock(head);
    if (!ph) throw new IndexerError('no_head', `block ${head} not available from RPC`);
    await witnessHeader(head, ph.hash);
  }
  const maxRetries = o.maxPageRetries ?? 5;
  const maxReorgs = o.maxReorgsPerRun ?? 8;
  let retries = 0;
  const bumpReorgs = () => {
    if (reorgs > maxReorgs) throw new IndexerError('reorg_storm', `more than ${maxReorgs} rollbacks in one run; refusing to continue (provider flapping?)`);
  };

  const bySourceAddr = new Map(sources.map((s) => [lc(s.address), s]));
  const ids = sources.map((s) => s.id);
  const res: RunResult = {
    chainId,
    head,
    headSource,
    fromBlock: null,
    scannedTo: null,
    pages: 0,
    logs: 0,
    inserted: 0,
    duplicates: 0,
    undecoded: 0,
    reorgs,
    pageSizeEnd: pageSize,
    complete: false,
    witness: witness ? (witnessLogs ? 'headers_and_logs' : 'headers') : 'none',
  };
  const insertEvent = db.prepare(
    `INSERT OR IGNORE INTO events (chain_id, block_hash, tx_hash, log_index, block_number, block_timestamp, address, source_id, contract, name, args)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertBlock = db.prepare(
    `INSERT INTO blocks (chain_id, number, hash, parent_hash, timestamp) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chain_id, number) DO UPDATE SET hash = excluded.hash,
       parent_hash = CASE WHEN excluded.parent_hash != '' THEN excluded.parent_hash ELSE blocks.parent_hash END,
       timestamp = excluded.timestamp`,
  );
  const updCp = db.prepare(`UPDATE checkpoints SET block_number = ?, block_hash = ?, updated_at = ? WHERE source_id = ?`);
  const readCp = db.prepare(`SELECT block_number FROM checkpoints WHERE source_id = ?`);
  let successStreak = 0;
  let firstPage = true;
  const addrChunk = Math.max(1, Math.floor(o.maxAddressesPerQuery ?? 500));

  while (res.pages < maxPages) {
    const cps = checkpoints(db, ids);
    const frontier = Math.min(...[...cps.values()].map((c) => c.block_number));
    const from = BigInt(frontier) + 1n;
    if (from > head) {
      res.complete = true;
      break;
    }
    if (res.fromBlock === null) res.fromBlock = from;
    const to = from + pageSize - 1n < head ? from + pageSize - 1n : head;

    // Parent-hash continuity check against the stored header of `from - 1`.
    if (parentCheck === 'every_page' || firstPage) {
      const prev = storedBlock(db, chainId, from - 1n);
      if (prev) {
        const first = await rpc.getBlock(from);
        if (!first) throw new IndexerError('no_head', `block ${from} not available from RPC`);
        if (lc(first.parentHash) !== prev.hash) {
          const ancestor = await findAncestor(db, rpc, chainId, from - 2n, window);
          rollbackTo(db, chainId, ancestor, { checkpointBlock: from - 1n, oldHash: prev.hash, newHash: lc(first.parentHash) });
          log('reorg detected by parent-hash check; rolled back', { chainId, at: (from - 1n).toString(), ancestor: ancestor.toString() });
          res.reorgs = ++reorgs;
          bumpReorgs();
          continue;
        }
      }
      firstPage = false;
    }

    const addresses = sources.filter((s) => BigInt(cps.get(s.id)!.block_number) < to).map((s) => lc(s.address));
    let logs: RawLog[];
    try {
      logs = await getLogsChunked(rpc, addresses, from, to, addrChunk);
    } catch (e) {
      const kind = classifyRpcError(e);
      if ((kind === 'range_too_large' || kind === 'timeout') && pageSize > minPage) {
        // Providers that state their limit ("only N are allowed") get exactly that; otherwise halve.
        const stated = /only (\d+) (?:blocks )?are allowed/i.exec(errorText(e));
        const limit = stated ? BigInt(stated[1]!) : 0n;
        pageSize = limit > 0n && limit < pageSize ? limit : pageSize / 2n > minPage ? pageSize / 2n : minPage;
        if (limit > 0n && limit < maxPage) maxPage = limit;
        successStreak = 0;
        log('shrinking page size', { pageSize: pageSize.toString(), reason: kind });
        continue;
      }
      if (kind === 'range_too_large') throw new IndexerError('page_too_small', `range error at minimum page size: ${errorText(e).slice(0, 200)}`);
      throw e;
    }
    // Never trust the provider to honour the range: a log outside [from, to] would be stored past the cutoff (or
    // rewrite an already-indexed header); two logs at one (block, logIndex) break the event key and API cursors.
    const seenPos = new Set<string>();
    const asked = new Set(addresses);
    for (const l of logs) {
      // Red team IDX-11: eth_getLogs over a fixed range never reports `removed` logs (only filters and
      // subscriptions do), and never logs of other addresses. Skipping them let a lying provider drop an event
      // (removed: true) while the checkpoint advanced. Fail closed instead.
      if (l.removed) throw new IndexerError('inconsistent_page', `RPC returned a removed log at block ${l.blockNumber} for a fixed-range query`);
      if (!asked.has(lc(l.address))) throw new IndexerError('inconsistent_page', `RPC returned a log of an address that was not requested at block ${l.blockNumber}`);
      if (l.blockNumber < from || l.blockNumber > to) throw new IndexerError('inconsistent_page', `RPC returned a log at block ${l.blockNumber} outside the requested range ${from}..${to}`);
      if (!Number.isSafeInteger(l.logIndex) || l.logIndex < 0) throw new IndexerError('inconsistent_page', `RPC returned an invalid logIndex at block ${l.blockNumber}`);
      const pos = `${l.blockNumber}:${l.logIndex}`;
      if (seenPos.has(pos)) throw new IndexerError('inconsistent_page', `RPC returned two logs at block ${l.blockNumber} logIndex ${l.logIndex}`);
      seenPos.add(pos);
    }
    const endHeader = await rpc.getBlock(to);
    if (!endHeader) throw new IndexerError('no_head', `block ${to} not available from RPC`);
    // G-R1: the page end header and (by default) the page's logs must match an independent provider. Below a
    // finalized cutoff they cannot legitimately differ, so a disagreement stops the run instead of retrying.
    await witnessHeader(to, endHeader.hash);
    if (witness && witnessLogs) {
      const wLogs = await getLogsChunked(witness, addresses, from, to, addrChunk);
      const a = logFingerprints(logs);
      const b = logFingerprints(wLogs);
      if (a.length !== b.length || a.some((x, i) => x !== b[i])) {
        throw new IndexerError('witness_mismatch', `[witness_mismatch] providers disagree on logs in ${from}..${to} (${a.length} vs witness ${b.length})`);
      }
    }

    // Headers for blocks that carry logs (timestamps + hash consistency).
    const headers = new Map<bigint, Pick<BlockHeader, 'hash' | 'parentHash' | 'timestamp'>>();
    headers.set(to, endHeader);
    let inconsistent = false;
    for (const l of logs) {
      if (l.removed) continue;
      const known = headers.get(l.blockNumber);
      if (known) {
        if (lc(known.hash) !== lc(l.blockHash)) inconsistent = true;
        continue;
      }
      if (o.trustLogTimestamps && l.blockTimestamp !== undefined && l.blockTimestamp > 0n) {
        headers.set(l.blockNumber, { hash: l.blockHash, parentHash: '' as Hex, timestamp: l.blockTimestamp });
      } else {
        const h = await rpc.getBlock(l.blockNumber);
        if (!h) throw new IndexerError('no_head', `block ${l.blockNumber} not available from RPC`);
        if (lc(h.hash) !== lc(l.blockHash)) inconsistent = true;
        headers.set(l.blockNumber, h);
      }
    }
    if (inconsistent) {
      // Logs and headers disagree: the range changed under us. Retry the page (reorg check runs first).
      if (++retries > maxRetries) throw new IndexerError('inconsistent_page', `logs and headers still disagree after ${maxRetries} retries (${from}..${to})`);
      log('inconsistent page (block hash mismatch); retrying', { from: from.toString(), to: to.toString() });
      res.reorgs = reorgs += await detectAndRollback(db, rpc, chainId, window, log);
      bumpReorgs();
      firstPage = true;
      continue;
    }

    let pageInserted = 0;
    let pageDup = 0;
    let pageUndecoded = 0;
    const stale = new Error('stale checkpoint');
    try {
    tx(db, () => {
      // Optimistic concurrency: another process (second indexer, operator rollback) may have moved a checkpoint
      // since we read it. Committing on a stale view could advance a checkpoint over rolled-back blocks (a gap).
      for (const s of sources) {
        const cur = readCp.get(s.id) as { block_number: number } | undefined;
        if (!cur || cur.block_number !== cps.get(s.id)!.block_number) throw stale;
      }
      for (const [n, h] of headers) insertBlock.run(chainId, Number(n), lc(h.hash), h.parentHash ? lc(h.parentHash) : '', Number(h.timestamp));
      for (const l of logs) {
        if (l.removed) continue;
        const src = bySourceAddr.get(lc(l.address));
        if (!src) continue;
        if (BigInt(cps.get(src.id)!.block_number) >= l.blockNumber) {
          pageDup++;
          continue;
        }
        const d = decodeLog(src.contract, l);
        if (!d) {
          // A known event signature that does not decode canonically is a lying/broken provider or ABI drift:
          // skipping it would advance the checkpoint past a lost event. Unknown signatures are counted only.
          if (l.topics[0] && hasEventTopic(src.contract, l.topics[0])) throw new IndexerError('inconsistent_page', `undecodable ${src.contract} log at block ${l.blockNumber} logIndex ${l.logIndex}`);
          pageUndecoded++;
          continue;
        }
        const ts = headers.get(l.blockNumber)!.timestamp;
        if (ts <= 0n) throw new IndexerError('inconsistent_page', `block ${l.blockNumber} has no valid timestamp`);
        const r = insertEvent.run(chainId, lc(l.blockHash), lc(l.transactionHash), l.logIndex, Number(l.blockNumber), Number(ts), lc(l.address), src.id, src.contract, d.name, JSON.stringify(d.args));
        if (Number(r.changes) === 1) pageInserted++;
        else pageDup++;
      }
      const now = new Date().toISOString();
      for (const s of sources) {
        const c = cps.get(s.id)!;
        if (BigInt(c.block_number) < to) updCp.run(Number(to), lc(endHeader.hash), now, s.id);
      }
    });
    } catch (e) {
      if (e !== stale) throw e;
      if (++retries > maxRetries) throw new IndexerError('inconsistent_page', `checkpoints keep changing under this run (concurrent indexer?)`);
      log('checkpoint changed by another writer; re-reading', { from: from.toString() });
      firstPage = true;
      continue;
    }
    retries = 0;
    res.undecoded += pageUndecoded;
    res.pages++;
    res.logs += logs.length;
    res.inserted += pageInserted;
    res.duplicates += pageDup;
    res.scannedTo = to;
    log('page', { from: from.toString(), to: to.toString(), logs: logs.length, inserted: pageInserted });
    successStreak++;
    if (successStreak >= 2 && pageSize < maxPage && logs.length < 1000) {
      pageSize = pageSize * 2n < maxPage ? pageSize * 2n : maxPage;
      successStreak = 0;
    }
  }
  if (!res.complete) {
    const cps = checkpoints(db, ids);
    res.complete = Math.min(...[...cps.values()].map((c) => c.block_number)) >= Number(head);
  }
  res.pageSizeEnd = pageSize;
  return res;
}

/** Order-independent, content-complete identity of each non-removed log, for cross-provider comparison. */
function logFingerprints(logs: readonly RawLog[]): string[] {
  return logs
    .filter((l) => !l.removed)
    .map((l) => [l.blockNumber, l.logIndex, lc(l.blockHash), lc(l.transactionHash), lc(l.address), l.topics.map(lc).join(','), lc(l.data)].join('|'))
    .sort();
}

/** Binary search for the first block where `address` has code (archive RPC required). */
export async function findDeploymentBlock(rpc: IndexerRpc, address: Hex, lo: bigint, hi: bigint): Promise<bigint | null> {
  if (!rpc.getCode) throw new Error('RPC adapter has no getCode');
  const has = async (b: bigint) => {
    const c = await rpc.getCode!(address, b);
    return c !== undefined && c !== '0x';
  };
  if (!(await has(hi))) return null;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await has(mid)) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}
