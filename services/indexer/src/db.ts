/**
 * SQLite storage (node:sqlite, built into Node 26) with forward-only migrations.
 *
 * One database file is shared by indexer, settlement, monitoring and api (api opens it read-only).
 * Chain-derived state (events, blocks, checkpoints) is kept separate from offchain computed state
 * (epoch snapshots, reconciliation results, job runs). Everything chain-derived can be rebuilt from RPC.
 *
 * Conventions: block numbers / log indexes are INTEGER (safe: < 2^53); amounts and other uint256 values
 * are decimal TEXT; addresses and hashes are lowercase 0x-hex TEXT.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = DatabaseSync;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'chain_ingestion',
    sql: `
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        contract TEXT NOT NULL,          -- 'RobinhoodLocker' | economics contract name
        kind TEXT NOT NULL,              -- 'hoodlock' | 'economics'
        start_block INTEGER NOT NULL,
        external INTEGER NOT NULL DEFAULT 0, -- 1 = third-party contract (HoodLock), never written by Omega
        UNIQUE (chain_id, address)
      );
      CREATE TABLE checkpoints (
        source_id TEXT PRIMARY KEY REFERENCES sources(id),
        block_number INTEGER NOT NULL,   -- last block fully scanned (inclusive)
        block_hash TEXT NOT NULL,
        head_block INTEGER,              -- target head (cutoff) seen by the last run
        updated_at TEXT NOT NULL
      );
      CREATE TABLE blocks (
        chain_id INTEGER NOT NULL,
        number INTEGER NOT NULL,
        hash TEXT NOT NULL,
        parent_hash TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        PRIMARY KEY (chain_id, number)
      );
      CREATE TABLE events (
        chain_id INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        block_timestamp INTEGER NOT NULL,
        address TEXT NOT NULL,
        source_id TEXT NOT NULL,
        contract TEXT NOT NULL,
        name TEXT NOT NULL,
        args TEXT NOT NULL,              -- JSON, uint as decimal strings, addresses lowercase
        PRIMARY KEY (chain_id, block_hash, tx_hash, log_index)
      );
      CREATE INDEX events_by_contract ON events (chain_id, contract, name, block_number, log_index);
      CREATE INDEX events_by_block ON events (chain_id, block_number);
      CREATE TABLE reorgs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chain_id INTEGER NOT NULL,
        detected_at TEXT NOT NULL,
        checkpoint_block INTEGER NOT NULL,
        ancestor_block INTEGER NOT NULL,
        old_hash TEXT NOT NULL,
        new_hash TEXT NOT NULL,
        events_removed INTEGER NOT NULL
      );
      CREATE TABLE job_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,            -- running | ok | error
        details TEXT,                    -- JSON, no addresses of API callers, no secrets
        error TEXT                       -- redacted
      );
      CREATE INDEX job_runs_by_job ON job_runs (job, id);
    `,
  },
  {
    version: 2,
    name: 'settlement_state',
    sql: `
      CREATE TABLE epoch_snapshots (
        chain_id INTEGER NOT NULL,
        distributor TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        status TEXT NOT NULL,            -- computed | proposed | superseded
        root TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        total_weight TEXT NOT NULL,
        from_block INTEGER NOT NULL,
        to_block INTEGER NOT NULL,
        to_block_hash TEXT NOT NULL,
        code_version TEXT NOT NULL,
        bundle TEXT NOT NULL,            -- full reproducible snapshot JSON
        computed_at TEXT NOT NULL,
        PRIMARY KEY (chain_id, distributor, epoch, snapshot_hash)
      );
      CREATE INDEX epoch_snapshots_latest ON epoch_snapshots (chain_id, distributor, epoch, computed_at);
      CREATE TABLE discrepancies (
        id TEXT PRIMARY KEY,             -- deterministic: hash(check, chain, asset, block)
        chain_id INTEGER NOT NULL,
        check_name TEXT NOT NULL,
        severity TEXT NOT NULL,
        asset TEXT,
        expected TEXT NOT NULL,
        actual TEXT NOT NULL,
        at_block INTEGER NOT NULL,
        detected_at TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE buyback_proposals (
        id TEXT PRIMARY KEY,
        chain_id INTEGER NOT NULL,
        asset TEXT NOT NULL,
        created_at TEXT NOT NULL,
        proposal TEXT NOT NULL           -- JSON; proposals are never signed or submitted by this service
      );
    `,
  },
  {
    version: 3,
    name: 'checkpoint_head_source',
    sql: `
      -- Which cutoff the last run used: finalized_tag | depth_fallback | latest_minus_confirmations.
      ALTER TABLE checkpoints ADD COLUMN head_source TEXT;
    `,
  },
  {
    version: 4,
    name: 'api_aggregate_indexes',
    sql: `
      -- Partial expression indexes for API read paths (services/api/src/data.ts). Both queries are correct without
      -- them, only slower, so an API on an older schema still answers.
      -- /v1/hoodlock/stats (hoodlockStats): covering; rows grouped by lock id in (block, log) order with the fields
      -- the aggregate reads, so it streams without a temp sort or table lookups.
      CREATE INDEX events_hoodlock_by_id ON events (
        chain_id, json_extract(args, '$.id'), name, block_number, log_index,
        json_extract(args, '$.token'), json_extract(args, '$.unlockTime'), json_extract(args, '$.newUnlockTime')
      ) WHERE contract = 'RobinhoodLocker';
      -- /v1/revenue/receipts (receiptStatus): settled/refunded lookup for the keys on one page.
      CREATE INDEX events_feecollector_by_key ON events (chain_id, json_extract(args, '$.key'), block_number, log_index, name)
        WHERE contract = 'FeeCollector';
    `,
  },
  {
    version: 5,
    name: 'agent_wallet_indexes',
    sql: `
      -- Agent wallet read paths (services/api/src/data.ts agentWallets*). Correct without them, only slower.
      -- /v1/agent-wallets/:chain/owner/:owner: WalletCreated of the agent wallet factories by owner.
      CREATE INDEX events_agent_wallets_by_owner ON events (chain_id, json_extract(args, '$.owner'), block_number, log_index)
        WHERE name = 'WalletCreated';
      -- /v1/agent-wallets/:chain/:wallet/proposals | notes: one v2 wallet's events in (block, log) order.
      CREATE INDEX events_agent_wallet_by_address ON events (chain_id, address, block_number, log_index)
        WHERE contract = 'OmegaAgentWalletV2';
    `,
  },
];

export interface OpenDbOptions {
  readOnly?: boolean;
  /** Skip migrations (read-only consumers). */
  migrate?: boolean;
}

export function openDb(path: string, opts: OpenDbOptions = {}): Db {
  if (path !== ':memory:' && !opts.readOnly) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly: opts.readOnly ?? false });
  if (!opts.readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    if (opts.migrate ?? true) migrate(db);
  }
  return db;
}

export function migrate(db: Db, migrations: readonly Migration[] = MIGRATIONS): number[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const applied = new Set((db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map((r) => r.version));
  const done: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(m.version)) continue;
    // Re-check under the write lock: another process may have applied it since the read above.
    const applied2 = tx(db, () => {
      if (db.prepare('SELECT 1 AS x FROM schema_migrations WHERE version = ?').get(m.version)) return false;
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, new Date().toISOString());
      return true;
    });
    if (applied2) done.push(m.version);
  }
  return done;
}

export function schemaVersion(db: Db): number {
  const r = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | undefined;
  return r?.v ?? 0;
}

/** Run `fn` in a transaction (BEGIN IMMEDIATE so concurrent writers wait instead of interleaving). */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---- job runs (shared by every service) ----
export function startJob(db: Db, job: string): number {
  const r = db.prepare('INSERT INTO job_runs (job, started_at, status) VALUES (?, ?, ?)').run(job, new Date().toISOString(), 'running');
  return Number(r.lastInsertRowid);
}

export function finishJob(db: Db, id: number, status: 'ok' | 'error', details?: unknown, error?: string): void {
  db.prepare('UPDATE job_runs SET finished_at = ?, status = ?, details = ?, error = ? WHERE id = ?').run(
    new Date().toISOString(),
    status,
    details === undefined ? null : JSON.stringify(details, jsonReplacer),
    error ?? null,
    id,
  );
}

export function jsonReplacer(_k: string, v: unknown): unknown {
  return typeof v === 'bigint' ? v.toString() : v;
}
