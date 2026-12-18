/** Read helpers over indexed data (used by settlement, api and monitoring). */
import type { Db } from './db.ts';

export interface EventRow {
  chain_id: number;
  block_hash: string;
  tx_hash: string;
  log_index: number;
  block_number: number;
  block_timestamp: number;
  address: string;
  source_id: string;
  contract: string;
  name: string;
  args: string;
}

export interface StoredEvent<A = Record<string, unknown>> {
  chainId: number;
  blockNumber: bigint;
  blockHash: string;
  blockTimestamp: bigint;
  txHash: string;
  logIndex: number;
  address: string;
  sourceId: string;
  contract: string;
  name: string;
  args: A;
}

export function toStored<A = Record<string, unknown>>(r: EventRow): StoredEvent<A> {
  return {
    chainId: r.chain_id,
    blockNumber: BigInt(r.block_number),
    blockHash: r.block_hash,
    blockTimestamp: BigInt(r.block_timestamp),
    txHash: r.tx_hash,
    logIndex: r.log_index,
    address: r.address,
    sourceId: r.source_id,
    contract: r.contract,
    name: r.name,
    args: JSON.parse(r.args) as A,
  };
}

export interface EventQuery {
  chainId?: number;
  contract?: string;
  names?: string[];
  address?: string;
  fromBlock?: bigint;
  toBlock?: bigint;
  /** Opaque cursor: "<block>:<logIndex>:<txHash>" — exclusive, ascending order. */
  after?: { block: bigint; logIndex: number };
  limit?: number;
  order?: 'asc' | 'desc';
}

/** Deterministic order: (block_number, log_index). */
export function queryEvents<A = Record<string, unknown>>(db: Db, q: EventQuery = {}): StoredEvent<A>[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.chainId !== undefined) (where.push('chain_id = ?'), params.push(q.chainId));
  if (q.contract) (where.push('contract = ?'), params.push(q.contract));
  if (q.address) (where.push('address = ?'), params.push(q.address.toLowerCase()));
  if (q.names?.length) (where.push(`name IN (${q.names.map(() => '?').join(',')})`), params.push(...q.names));
  if (q.fromBlock !== undefined) (where.push('block_number >= ?'), params.push(Number(q.fromBlock)));
  if (q.toBlock !== undefined) (where.push('block_number <= ?'), params.push(Number(q.toBlock)));
  const desc = q.order === 'desc';
  if (q.after) {
    where.push(desc ? '(block_number < ? OR (block_number = ? AND log_index < ?))' : '(block_number > ? OR (block_number = ? AND log_index > ?))');
    params.push(Number(q.after.block), Number(q.after.block), q.after.logIndex);
  }
  // Red team SVC-04: with `name IN (a, b)` plus ORDER BY block_number, SQLite (no ANALYZE stats) picked
  // events_by_block and scanned every event of the chain (~1 s per /v1/revenue/receipts at 200k HoodLock events,
  // although FeeCollector had none). A contract filter always has a selective index: force it.
  const hint = q.chainId !== undefined && q.contract ? ' INDEXED BY events_by_contract' : '';
  const sql = `SELECT * FROM events${hint} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY block_number ${desc ? 'DESC' : 'ASC'}, log_index ${desc ? 'DESC' : 'ASC'}${q.limit ? ` LIMIT ${Math.floor(q.limit)}` : ''}`;
  return (db.prepare(sql).all(...params) as unknown as EventRow[]).map((r) => toStored<A>(r));
}

export interface SourceStatus {
  id: string;
  chainId: number;
  address: string;
  contract: string;
  kind: string;
  external: boolean;
  startBlock: bigint;
  checkpointBlock: bigint;
  checkpointHash: string;
  headBlock: bigint | null;
  /** Cutoff used by the last run; null before the first run or for DBs written before migration 3. */
  headSource: string | null;
  updatedAt: string;
  events: number;
}

/**
 * Sources with their checkpoints, without per-source event counts. The counts need a scan of every event row
 * (`source_id` is not indexed), so hot paths (every API response's freshness header) must use this instead of
 * `sourceStatus` (red team SVC-01).
 */
export function sourceHeads(db: Db): Omit<SourceStatus, 'events'>[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.chain_id, s.address, s.contract, s.kind, s.external, s.start_block, c.block_number, c.block_hash, c.head_block, c.head_source, c.updated_at
       FROM sources s JOIN checkpoints c ON c.source_id = s.id ORDER BY s.chain_id, s.id`,
    )
    .all() as Record<string, number | string | null>[];
  return rows.map((r) => ({
    id: String(r.id),
    chainId: Number(r.chain_id),
    address: String(r.address),
    contract: String(r.contract),
    kind: String(r.kind),
    external: Number(r.external) === 1,
    startBlock: BigInt(r.start_block as number),
    checkpointBlock: BigInt(r.block_number as number),
    checkpointHash: String(r.block_hash),
    headBlock: r.head_block === null ? null : BigInt(r.head_block as number),
    headSource: r.head_source === null || r.head_source === undefined ? null : String(r.head_source),
    updatedAt: String(r.updated_at),
  }));
}

/** `sourceHeads` plus the number of stored events per source (a full scan of `events`: not for hot paths). */
export function sourceStatus(db: Db): SourceStatus[] {
  const count = db.prepare('SELECT COUNT(*) AS n FROM events WHERE source_id = ?');
  return sourceHeads(db).map((s) => ({ ...s, events: Number((count.get(s.id) as { n: number }).n) }));
}

/**
 * Cheap token that changes whenever indexed data can have changed: any checkpoint move (new page, rollback), a
 * recorded reorg, or a new or superseded epoch snapshot. Used by the API to memoise aggregate responses.
 */
export function dataVersion(db: Db): string {
  const cp = db.prepare(`SELECT group_concat(source_id || ':' || block_number || ':' || block_hash || ':' || updated_at, '|') AS v FROM (SELECT * FROM checkpoints ORDER BY source_id)`).get() as { v: string | null };
  const rg = db.prepare('SELECT COUNT(*) AS n, MAX(rowid) AS m FROM reorgs').get() as { n: number; m: number | null };
  const sn = db.prepare(`SELECT COUNT(*) AS n, MAX(computed_at) AS m, SUM(status = 'superseded') AS s, SUM(status = 'proposed') AS p FROM epoch_snapshots`).get() as { n: number; m: string | null; s: number | null; p: number | null };
  return `${cp.v ?? ''}#${rg.n}:${rg.m ?? 0}#${sn.n}:${sn.m ?? ''}:${sn.s ?? 0}:${sn.p ?? 0}`;
}

export function eventCounts(db: Db, chainId: number, contract: string): Record<string, number> {
  const rows = db.prepare('SELECT name, COUNT(*) AS n FROM events WHERE chain_id = ? AND contract = ? GROUP BY name').all(chainId, contract) as { name: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.name, Number(r.n)]));
}

export function eventRange(db: Db, chainId: number, contract: string): { first: bigint | null; last: bigint | null } {
  const r = db.prepare('SELECT MIN(block_number) AS a, MAX(block_number) AS b FROM events WHERE chain_id = ? AND contract = ?').get(chainId, contract) as { a: number | null; b: number | null };
  return { first: r.a === null ? null : BigInt(r.a), last: r.b === null ? null : BigInt(r.b) };
}

export function reorgCount(db: Db, chainId?: number): number {
  const r = (chainId === undefined ? db.prepare('SELECT COUNT(*) AS n FROM reorgs').get() : db.prepare('SELECT COUNT(*) AS n FROM reorgs WHERE chain_id = ?').get(chainId)) as { n: number };
  return Number(r.n);
}

export function blockHash(db: Db, chainId: number, n: bigint): string | null {
  const r = db.prepare('SELECT hash FROM blocks WHERE chain_id = ? AND number = ?').get(chainId, Number(n)) as { hash: string } | undefined;
  return r?.hash ?? null;
}

export interface JobRun {
  id: number;
  job: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | 'ok' | 'error';
  details: unknown;
  error: string | null;
}

export function recentJobs(db: Db, opts: { job?: string; limit?: number; sinceIso?: string } = {}): JobRun[] {
  const where: string[] = [];
  const p: (string | number)[] = [];
  if (opts.job) (where.push('job = ?'), p.push(opts.job));
  if (opts.sinceIso) (where.push('started_at >= ?'), p.push(opts.sinceIso));
  const rows = db.prepare(`SELECT * FROM job_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${opts.limit ?? 50}`).all(...p) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    job: String(r.job),
    startedAt: String(r.started_at),
    finishedAt: (r.finished_at as string | null) ?? null,
    status: r.status as JobRun['status'],
    details: r.details ? JSON.parse(String(r.details)) : null,
    error: (r.error as string | null) ?? null,
  }));
}
