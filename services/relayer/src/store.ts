/**
 * Replay protection store.
 * Nullifier hashes the relay has accepted are kept so a second job for the same note is rejected before any
 * RPC work. Optional node:sqlite persistence (RELAYER_DB_PATH); in-memory otherwise. Stores only the nullifier
 * hash (already public once the withdrawal lands), the job id and status — no recipient, proof or IP.
 */
import { DatabaseSync } from 'node:sqlite';

/** 'reverted': mined but reverted (the note is not spent). 'failed' is the older name of the same state (old databases). */
export type JobStatus = 'reserved' | 'submitted' | 'confirmed' | 'reverted' | 'failed';
export interface JobRecord {
  jobId: string;
  nullifierHash: string;
  idempotencyKey: string | null;
  status: JobStatus;
  txHash: string | null;
  createdAt: number;
}

export interface ReplayStore {
  getByNullifier(n: string): JobRecord | undefined;
  getByIdempotencyKey(k: string): JobRecord | undefined;
  getById(jobId: string): JobRecord | undefined;
  /** Atomically reserve; returns false if the nullifier is already reserved/submitted. */
  reserve(r: JobRecord): boolean;
  update(jobId: string, status: JobStatus, txHash: string | null): void;
  release(jobId: string): void;
  /** Up to `limit` jobs in `status`, oldest first (reconciling 'submitted' jobs whose receipt never arrived). */
  listByStatus(status: JobStatus, limit: number): JobRecord[];
}

export function memoryStore(): ReplayStore {
  const byN = new Map<string, JobRecord>();
  const byK = new Map<string, JobRecord>();
  const byId = new Map<string, JobRecord>();
  return {
    getByNullifier: (n) => byN.get(n),
    getByIdempotencyKey: (k) => byK.get(k),
    getById: (id) => byId.get(id),
    reserve(r) {
      if (byN.has(r.nullifierHash)) return false;
      byN.set(r.nullifierHash, r);
      byId.set(r.jobId, r);
      if (r.idempotencyKey) byK.set(r.idempotencyKey, r);
      return true;
    },
    update(id, status, txHash) {
      const r = byId.get(id);
      if (r) Object.assign(r, { status, txHash });
    },
    release(id) {
      const r = byId.get(id);
      if (!r) return;
      byN.delete(r.nullifierHash);
      byId.delete(id);
      if (r.idempotencyKey) byK.delete(r.idempotencyKey);
    },
    listByStatus(status, limit) {
      const out: JobRecord[] = [];
      for (const r of byId.values()) {
        if (out.length >= limit) break;
        if (r.status === status) out.push(r);
      }
      return out;
    },
  };
}

export function sqliteStore(path: string): ReplayStore {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS relay_jobs (
    job_id TEXT PRIMARY KEY, nullifier_hash TEXT NOT NULL UNIQUE, idempotency_key TEXT UNIQUE,
    status TEXT NOT NULL, tx_hash TEXT, created_at INTEGER NOT NULL)`);
  const row = (r: Record<string, unknown> | undefined): JobRecord | undefined =>
    r && {
      jobId: String(r.job_id),
      nullifierHash: String(r.nullifier_hash),
      idempotencyKey: (r.idempotency_key as string | null) ?? null,
      status: r.status as JobStatus,
      txHash: (r.tx_hash as string | null) ?? null,
      createdAt: Number(r.created_at),
    };
  const qN = db.prepare('SELECT * FROM relay_jobs WHERE nullifier_hash = ?');
  const qK = db.prepare('SELECT * FROM relay_jobs WHERE idempotency_key = ?');
  const qId = db.prepare('SELECT * FROM relay_jobs WHERE job_id = ?');
  const ins = db.prepare('INSERT OR IGNORE INTO relay_jobs (job_id, nullifier_hash, idempotency_key, status, tx_hash, created_at) VALUES (?,?,?,?,?,?)');
  const upd = db.prepare('UPDATE relay_jobs SET status = ?, tx_hash = ? WHERE job_id = ?');
  const del = db.prepare('DELETE FROM relay_jobs WHERE job_id = ?');
  const qS = db.prepare('SELECT * FROM relay_jobs WHERE status = ? ORDER BY created_at LIMIT ?');
  return {
    getByNullifier: (n) => row(qN.get(n) as Record<string, unknown> | undefined),
    getByIdempotencyKey: (k) => row(qK.get(k) as Record<string, unknown> | undefined),
    getById: (id) => row(qId.get(id) as Record<string, unknown> | undefined),
    reserve: (r) => ins.run(r.jobId, r.nullifierHash, r.idempotencyKey, r.status, r.txHash, r.createdAt).changes === 1,
    update: (id, s, tx) => void upd.run(s, tx, id),
    release: (id) => void del.run(id),
    listByStatus: (status, limit) => (qS.all(status, limit) as Record<string, unknown>[]).map((r) => row(r)!),
  };
}
