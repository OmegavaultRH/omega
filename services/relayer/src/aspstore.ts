/**
 * Persistence for the ASP postman (memory, or node:sqlite in the same file as the replay store, e.g. /data/relayer.sqlite).
 * Stores only public chain data: pool, label, depositor, tx hash, block, policy status. Nothing a user sent the relay.
 */
import { DatabaseSync } from 'node:sqlite';

export type DepositStatus = 'pending' | 'approved' | 'denied' | 'rejected';
export interface DepositRecord {
  pool: string; // lower-case address
  label: string; // decimal
  depositor: string; // checksummed
  txHash: string;
  blockNumber: number;
  logIndex: number;
  blockTime: number; // unix s
  status: DepositStatus;
  reason: string;
  /** Position in the pool's ASP tree (0-based, approval order); null unless approved. */
  seq: number | null;
}
export interface Published {
  root: string;
  count: number;
  txHash: string | null;
  at: number;
}

export interface AspStore {
  getCursor(): bigint | null;
  setCursor(b: bigint): void;
  /** Inserts if (pool, label) is new; returns false for a duplicate (re-scanned range). */
  addDeposit(d: DepositRecord): boolean;
  pending(): DepositRecord[];
  /** Marks approved and appends it to the pool's tree (next seq). */
  approve(pool: string, label: string): number;
  setStatus(pool: string, label: string, status: Exclude<DepositStatus, 'approved'>, reason: string): void;
  approvedLabels(pool: string): string[];
  counts(pool: string): Record<DepositStatus, number>;
  getPublished(pool: string): Published | null;
  setPublished(pool: string, p: Published): void;
}

const emptyCounts = (): Record<DepositStatus, number> => ({ pending: 0, approved: 0, denied: 0, rejected: 0 });

export function memoryAspStore(): AspStore {
  let cursor: bigint | null = null;
  const deps = new Map<string, DepositRecord>();
  const order = new Map<string, string[]>();
  const pub = new Map<string, Published>();
  const k = (p: string, l: string) => `${p}:${l}`;
  return {
    getCursor: () => cursor,
    setCursor: (b) => void (cursor = b),
    addDeposit(d) {
      if (deps.has(k(d.pool, d.label))) return false;
      deps.set(k(d.pool, d.label), { ...d });
      return true;
    },
    pending: () => [...deps.values()].filter((d) => d.status === 'pending').sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex).map((d) => ({ ...d })),
    approve(pool, label) {
      const d = deps.get(k(pool, label));
      if (!d) throw new Error('unknown deposit');
      if (d.status === 'approved') return d.seq!;
      const list = order.get(pool) ?? [];
      d.status = 'approved';
      d.reason = 'approved';
      d.seq = list.length;
      list.push(label);
      order.set(pool, list);
      return d.seq;
    },
    setStatus(pool, label, status, reason) {
      const d = deps.get(k(pool, label));
      if (d && d.status !== 'approved') Object.assign(d, { status, reason });
    },
    approvedLabels: (pool) => (order.get(pool) ?? []).slice(),
    counts(pool) {
      const c = emptyCounts();
      for (const d of deps.values()) if (d.pool === pool) c[d.status]++;
      return c;
    },
    getPublished: (pool) => pub.get(pool) ?? null,
    setPublished: (pool, p) => void pub.set(pool, { ...p }),
  };
}

export function sqliteAspStore(path: string): AspStore {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS asp_deposits (
      pool TEXT NOT NULL, label TEXT NOT NULL, depositor TEXT NOT NULL, tx_hash TEXT NOT NULL, block_number INTEGER NOT NULL,
      log_index INTEGER NOT NULL, block_time INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, seq INTEGER,
      PRIMARY KEY (pool, label));
    CREATE UNIQUE INDEX IF NOT EXISTS asp_deposits_seq ON asp_deposits (pool, seq);
    CREATE TABLE IF NOT EXISTS asp_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS asp_published (pool TEXT PRIMARY KEY, root TEXT NOT NULL, count INTEGER NOT NULL, tx_hash TEXT, at INTEGER NOT NULL);`);
  const row = (r: Record<string, unknown>): DepositRecord => ({
    pool: String(r.pool),
    label: String(r.label),
    depositor: String(r.depositor),
    txHash: String(r.tx_hash),
    blockNumber: Number(r.block_number),
    logIndex: Number(r.log_index),
    blockTime: Number(r.block_time),
    status: r.status as DepositStatus,
    reason: String(r.reason),
    seq: r.seq === null || r.seq === undefined ? null : Number(r.seq),
  });
  const qCursor = db.prepare(`SELECT v FROM asp_meta WHERE k = 'cursor'`);
  const setCursor = db.prepare(`INSERT INTO asp_meta (k, v) VALUES ('cursor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`);
  const ins = db.prepare(`INSERT OR IGNORE INTO asp_deposits (pool, label, depositor, tx_hash, block_number, log_index, block_time, status, reason, seq) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const qPending = db.prepare(`SELECT * FROM asp_deposits WHERE status = 'pending' ORDER BY block_number, log_index`);
  const qOne = db.prepare(`SELECT * FROM asp_deposits WHERE pool = ? AND label = ?`);
  const qNext = db.prepare(`SELECT COALESCE(MAX(seq) + 1, 0) AS n FROM asp_deposits WHERE pool = ? AND status = 'approved'`);
  const upApprove = db.prepare(`UPDATE asp_deposits SET status = 'approved', reason = 'approved', seq = ? WHERE pool = ? AND label = ?`);
  const upStatus = db.prepare(`UPDATE asp_deposits SET status = ?, reason = ? WHERE pool = ? AND label = ? AND status != 'approved'`);
  const qApproved = db.prepare(`SELECT label FROM asp_deposits WHERE pool = ? AND status = 'approved' ORDER BY seq`);
  const qCounts = db.prepare(`SELECT status, COUNT(*) AS n FROM asp_deposits WHERE pool = ? GROUP BY status`);
  const qPub = db.prepare(`SELECT * FROM asp_published WHERE pool = ?`);
  const upPub = db.prepare(`INSERT INTO asp_published (pool, root, count, tx_hash, at) VALUES (?,?,?,?,?) ON CONFLICT(pool) DO UPDATE SET root = excluded.root, count = excluded.count, tx_hash = excluded.tx_hash, at = excluded.at`);
  return {
    getCursor() {
      const r = qCursor.get() as { v?: string } | undefined;
      return r?.v ? BigInt(r.v) : null;
    },
    setCursor: (b) => void setCursor.run(b.toString()),
    addDeposit: (d) => ins.run(d.pool, d.label, d.depositor, d.txHash, d.blockNumber, d.logIndex, d.blockTime, d.status, d.reason, d.seq).changes === 1,
    pending: () => (qPending.all() as Record<string, unknown>[]).map(row),
    approve(pool, label) {
      const cur = qOne.get(pool, label) as Record<string, unknown> | undefined;
      if (!cur) throw new Error('unknown deposit');
      const r = row(cur);
      if (r.status === 'approved') return r.seq!;
      const n = Number((qNext.get(pool) as { n: number }).n);
      upApprove.run(n, pool, label);
      return n;
    },
    setStatus: (pool, label, status, reason) => void upStatus.run(status, reason, pool, label),
    approvedLabels: (pool) => (qApproved.all(pool) as { label: string }[]).map((r) => String(r.label)),
    counts(pool) {
      const c = emptyCounts();
      for (const r of qCounts.all(pool) as { status: DepositStatus; n: number }[]) c[r.status] = Number(r.n);
      return c;
    },
    getPublished(pool) {
      const r = qPub.get(pool) as Record<string, unknown> | undefined;
      return r ? { root: String(r.root), count: Number(r.count), txHash: (r.tx_hash as string | null) ?? null, at: Number(r.at) } : null;
    },
    setPublished: (pool, p) => void upPub.run(pool, p.root, p.count, p.txHash, p.at),
  };
}
