/**
 * Red-team PoCs for monitoring: false-green states and alert evasion.
 * In-memory databases and ephemeral ports only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, startJob, FakeChain, type Db, type IndexerRpc } from '@omega/indexer';
import { buildOpsStatus, buildStatusPage, indexerProbes, jobProbes, probeRpc, loadAlertRules, type MonitorConfig } from './monitor.ts';
import { createMonitorServer } from './server.ts';

const rules = loadAlertRules(new URL('../alert-rules.json', import.meta.url).pathname);
const NOW = Date.parse('2026-12-14T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

function dbWith(cp: { block: number; head: number | null; source?: string | null; updatedAt?: string }): Db {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO sources VALUES ('hl', 31337, '0xaa', 'RobinhoodLocker', 'hoodlock', 1, 1)`).run();
  db.prepare(`INSERT INTO checkpoints VALUES ('hl', ?, '0xh', ?, ?, ?)`).run(cp.block, cp.head, cp.updatedAt ?? iso(NOW - 60_000), cp.source === undefined ? 'finalized_tag' : cp.source);
  const j = db.prepare(`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('indexer:31337', ?, ?, 'ok')`);
  j.run(iso(NOW - 120_000), iso(NOW - 60_000));
  return db;
}

const okRpc = (): IndexerRpc => {
  const c = new FakeChain(31337);
  c.mine(20);
  c.finalizedDepth = 2n;
  return c;
};
const cfg = (rpc: IndexerRpc = okRpc()): MonitorConfig => ({ rpcTargets: [{ chainId: 31337, provider: 'fake', rpc }], rules, version: { service: 't', codeHash: 'x' }, environment: 'local' });

describe('MON-01 unknown is not green', () => {
  it('an indexer source that never completed a run does not make the overall status ok', async () => {
    const db = dbWith({ block: 0, head: null, source: null });
    expect(indexerProbes(db, NOW)[0]!.health).toBe('unknown');
    const s = await buildOpsStatus(db, cfg(), NOW);
    expect(s.overall).not.toBe('ok');
    expect(buildStatusPage(s, []).overall).not.toBe('ok');
  });
});

describe('MON-02 a failed run is not masked by missing lag data', () => {
  it('last run error + no head → degraded, not unknown', () => {
    const db = dbWith({ block: 0, head: null, source: null });
    db.prepare(`INSERT INTO job_runs (job, started_at, finished_at, status, error) VALUES ('indexer:31337', ?, ?, 'error', 'no_finalized')`).run(iso(NOW - 30_000), iso(NOW - 20_000));
    expect(indexerProbes(db, NOW)[0]!.health).toBe('degraded');
  });
});

describe('MON-03 finalized head moved backwards', () => {
  it('a provider whose finalized tag is below our checkpoint is flagged (was lag 0 → ok)', () => {
    const db = dbWith({ block: 5_000, head: 4_000 });
    expect(indexerProbes(db, NOW)[0]!.health).toBe('degraded');
  });
});

describe('G-R1 witness provider', () => {
  it('a run stopped because two providers disagreed is down, not merely degraded', () => {
    const db = dbWith({ block: 100, head: 100 });
    db.prepare(`INSERT INTO job_runs (job, started_at, finished_at, status, error) VALUES ('indexer:31337', ?, ?, 'error', ?)`).run(
      iso(NOW - 30_000), iso(NOW - 20_000), 'IndexerError: [witness_mismatch] providers disagree on logs in 1..9 (1 vs witness 2)');
    expect(indexerProbes(db, NOW)[0]!.health).toBe('down');
  });
  it('reports what the witness confirmed in the last successful run', () => {
    const db = dbWith({ block: 100, head: 100 });
    db.prepare(`INSERT INTO job_runs (job, started_at, finished_at, status, details) VALUES ('indexer:31337', ?, ?, 'ok', ?)`).run(
      iso(NOW - 30_000), iso(NOW - 20_000), JSON.stringify({ witness: 'headers_and_logs' }));
    const p = indexerProbes(db, NOW)[0]!;
    expect(p.witness).toBe('headers_and_logs');
    expect(p.health).toBe('ok');
  });
});

describe('MON-04 depth fallback cutoff (G-R4)', () => {
  it('an indexer running on latest-minus-depth instead of the finalized tag is not green', () => {
    const db = dbWith({ block: 100, head: 100, source: 'depth_fallback' });
    const p = indexerProbes(db, NOW)[0]!;
    expect(p.health).toBe('degraded');
    expect(p.headSource).toBe('depth_fallback');
  });
});

describe('MON-05 RPC probe false-green', () => {
  it('finalized tag unavailable → degraded (was ok with an error string)', async () => {
    const c = okRpc();
    const noFin: IndexerRpc = { chainId: () => c.chainId(), getLogs: (q) => c.getLogs(q), getBlock: async (t) => (t === 'finalized' ? Promise.reject(new Error('invalid block tag')) : c.getBlock(t)) };
    expect((await probeRpc(31337, 'fake', noFin)).health).toBe('degraded');
  });
  it('finalized above latest (inconsistent provider) → degraded', async () => {
    const c = okRpc();
    const liar: IndexerRpc = { chainId: () => c.chainId(), getLogs: (q) => c.getLogs(q), getBlock: async (t) => (t === 'finalized' ? { ...(await c.getBlock('latest'))!, number: 10_000n } : c.getBlock(t)) };
    expect((await probeRpc(31337, 'fake', liar)).health).toBe('degraded');
  });
});

describe('MON-06 job stuck in running', () => {
  it('a run that started hours ago and never finished (crash, livelock) is degraded', () => {
    const db = dbWith({ block: 100, head: 100 });
    startJob(db, 'settlement:epochs:31337');
    db.prepare(`UPDATE job_runs SET started_at = ? WHERE job = 'settlement:epochs:31337'`).run(iso(NOW - 5 * 3600_000));
    const j = jobProbes(db, NOW).find((x) => x.job.startsWith('settlement:'))!;
    expect(j.health).not.toBe('ok');
  });
});

describe('MON-07 DNS rebinding against the 127.0.0.1 ops server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'omega-mon-rt-'));
  let server: Server;
  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    rmSync(dir, { recursive: true, force: true });
  });
  const raw = (port: number, path: string, host: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });

  it('refuses requests whose Host header is not a loopback name (a rebinding page would send its own domain)', async () => {
    const db = dbWith({ block: 100, head: 100 });
    server = createMonitorServer({ db, config: cfg(), incidentsPath: join(dir, 'incidents.json') });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    expect(await raw(port, '/ops/roles', 'attacker.example')).toBe(421);
    expect(await raw(port, '/ops/diagnostics', `attacker.example:${port}`)).toBe(421);
    expect(await raw(port, '/ops/roles', `127.0.0.1:${port}`)).toBe(200);
    expect(await raw(port, '/ops/roles', `localhost:${port}`)).toBe(200);
  });
});
