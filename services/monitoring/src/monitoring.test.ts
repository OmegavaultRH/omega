import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { keccak256, toHex, type Abi, type Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb, runIndexer, FakeChain, startJob, finishJob, RewardDistributor_ABI, type Db } from '@omega/indexer';
import { recordDiscrepancies } from '@omega/settlement';
import { probeRpc, buildOpsStatus, evaluateRules, loadAlertRules, roleAssignments, buildStatusPage, diagnostics, type MonitorConfig } from './monitor.ts';
import { createMonitorServer } from './server.ts';
import type { Incident } from './types.ts';

const rules = loadAlertRules(new URL('../alert-rules.json', import.meta.url).pathname);
const LOCKER = '0x00000000000000000000000000000000000000aa' as Hex;
const RD = '0x00000000000000000000000000000000000000d1' as Hex;
const KEEPER = '0x00000000000000000000000000000000000000ee' as Hex;

let db: Db;
let chain: FakeChain;
let cfg: MonitorConfig;
beforeAll(async () => {
  db = openDb(':memory:');
  chain = new FakeChain();
  const role = keccak256(toHex('ROOT_PUBLISHER_ROLE'));
  chain.mineWithLogs([{ address: LOCKER, abi: HOODLOCK_ABI as unknown as Abi, eventName: 'Locked', args: { id: 0n, owner: KEEPER, token: KEEPER, amount: 1n, unlockTime: 9n ** 12n } }]);
  chain.mineWithLogs([
    { address: RD, abi: RewardDistributor_ABI as unknown as Abi, eventName: 'RoleGranted', args: { role, account: KEEPER, sender: KEEPER } },
    { address: RD, abi: RewardDistributor_ABI as unknown as Abi, eventName: 'RoleGranted', args: { role: ('0x' + '00'.repeat(32)) as Hex, account: KEEPER, sender: KEEPER } },
  ]);
  chain.mineWithLogs([{ address: RD, abi: RewardDistributor_ABI as unknown as Abi, eventName: 'RoleRevoked', args: { role: ('0x' + '00'.repeat(32)) as Hex, account: KEEPER, sender: KEEPER } }]);
  chain.mine(5);
  await runIndexer({
    db,
    rpc: chain,
    chainId: 31337,
    sources: [
      { id: 'hl', chainId: 31337, address: LOCKER, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n },
      { id: 'rd', chainId: 31337, address: RD, contract: 'RewardDistributor', kind: 'economics', startBlock: 1n },
    ],
    cutoff: 'latest',
  });
  const j = startJob(db, 'settlement:epochs:31337');
  finishJob(db, j, 'error', undefined, `boom at https://user:secret@rpc.example.com for ${KEEPER}`);
  recordDiscrepancies(db, 31337, 10n, [{ id: 'd1', check: '2_backing', severity: 'critical', asset: '0xusdc', expected: '>= 5', actual: '4' }]);
  cfg = { rpcTargets: [{ chainId: 31337, provider: 'fake', rpc: chain }], rules, version: { service: 'test', codeHash: 'x' }, environment: 'local' };
});

describe('probes', () => {
  it('RPC probe reports latency and finalized lag; wrong chain is down', async () => {
    chain.finalizedDepth = 3n;
    const p = await probeRpc(31337, 'fake', chain);
    expect(p.health).toBe('ok');
    expect(p.finalizedLagBlocks).toBe('3');
    const bad = await probeRpc(4663, 'fake', chain);
    expect(bad.health).toBe('down');
    const dead = await probeRpc(31337, 'fake', { ...chain, chainId: async () => { throw new Error('connect ECONNREFUSED https://x.example/key?apikey=SECRET'); } } as never);
    expect(dead.health).toBe('down');
    expect(dead.error).not.toContain('SECRET');
  });

  it('ops status aggregates indexer lag, jobs, failed settlement jobs, discrepancies and alerts', async () => {
    const s = await buildOpsStatus(db, cfg);
    expect(s.indexer.length).toBe(2);
    expect(s.indexer[0]!.lagBlocks).toBe('0');
    expect(s.failedSettlementJobs.map((j) => j.job)).toEqual(['settlement:epochs:31337']);
    expect(s.discrepancies[0]!.check).toBe('2_backing');
    expect(s.alerts.map((a) => a.rule)).toEqual(expect.arrayContaining(['settlement_failed', 'discrepancy_critical']));
    expect(s.overall).toBe('down');
    expect(s.deployment.omegaContracts).toBe('local anvil');
    expect(JSON.stringify(s)).not.toContain('secret@');
  });

  it('rules: lag thresholds', () => {
    const a = evaluateRules(rules, { rpc: [], jobs: [], discrepancies: [], indexer: [{ chainId: 1, sourceId: 's', health: 'ok', checkpointBlock: '0', headBlock: '300000', lagBlocks: '300000', lastRunAt: null, lastRunStatus: 'ok', events: 0, reorgs: 0 }] });
    expect(a.map((x) => x.rule).sort()).toEqual(['indexer_lag_crit', 'indexer_lag_warn']);
  });

  it('roles view reconstructs current holders (revocations applied)', () => {
    const r = roleAssignments(db);
    expect(r.map((x) => x.roleName)).toEqual(['ROOT_PUBLISHER_ROLE']);
  });

  it('diagnostics are redacted', () => {
    const d = diagnostics(db);
    expect(d[0]!.message).not.toContain(KEEPER);
    expect(d[0]!.message).not.toContain('secret');
  });
});

describe('monitoring HTTP', () => {
  let server: Server;
  let base: string;
  const dir = mkdtempSync(join(tmpdir(), 'omega-mon-'));
  const incidentsPath = join(dir, 'incidents.json');
  beforeAll(async () => {
    server = createMonitorServer({ db, config: cfg, incidentsPath, passphrase: 'correct horse battery', statusCacheMs: 0 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const incident: Incident = {
    id: 'inc-2026-12-14-rpc',
    title: 'Public RPC rate limiting',
    status: 'investigating',
    impact: 'minor',
    components: ['rpc'],
    startedAt: '2026-12-14T01:00:00.000Z',
    updatedAt: '2026-12-14T01:00:00.000Z',
    resolvedAt: null,
    updates: [{ at: '2026-12-14T01:00:00.000Z', status: 'investigating', message: 'Indexer backing off.' }],
    public: true,
  };

  it('serves status, roles, diagnostics with CORS for the ops origin only', async () => {
    const r = await fetch(base + '/ops/status', { headers: { origin: 'http://127.0.0.1:3400' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3400');
    const evil = await fetch(base + '/ops/status', { headers: { origin: 'https://evil.example' } });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    expect((await (await fetch(base + '/ops/roles')).json()).items.length).toBe(1);
    expect((await fetch(base + '/ops/diagnostics')).status).toBe(200);
    const pre = await fetch(base + '/ops/incidents', { method: 'OPTIONS', headers: { origin: 'http://localhost:3400' } });
    expect(pre.headers.get('access-control-allow-headers')).toContain('x-ops-passphrase');
  });

  it('incident editing requires the local passphrase, validates, rejects addresses in public text', async () => {
    const put = (body: unknown, pass?: string) => fetch(base + '/ops/incidents', { method: 'PUT', headers: { 'content-type': 'application/json', ...(pass ? { 'x-ops-passphrase': pass } : {}) }, body: JSON.stringify(body) });
    expect((await put({ items: [incident] })).status).toBe(401);
    expect((await put({ items: [incident] }, 'wrong')).status).toBe(401);
    expect((await put({ items: [{ ...incident, status: 'nope' }] }, 'correct horse battery')).status).toBe(400);
    expect((await put({ items: [{ ...incident, title: `user ${KEEPER} affected` }] }, 'correct horse battery')).status).toBe(400);
    const ok = await put({ items: [incident] }, 'correct horse battery');
    expect(ok.status).toBe(200);
    expect(JSON.parse(readFileSync(incidentsPath, 'utf8')).items[0].id).toBe(incident.id);
    const pub = await (await fetch(base + '/public/status.json')).json();
    expect(pub.incidents[0].id).toBe(incident.id);
    expect(pub.overall).toBe('degraded');
    expect(pub.notice).toMatch(/No production/);
  });

  it('editing is disabled without a configured passphrase', async () => {
    const s2 = createMonitorServer({ db, config: cfg, incidentsPath });
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r));
    const r = await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/ops/incidents`, { method: 'PUT', body: '{}' });
    expect(r.status).toBe(503);
    await new Promise<void>((r2) => s2.close(() => r2()));
  });

  it('status page excludes non-public incidents', async () => {
    const s = await buildOpsStatus(db, cfg);
    const page = buildStatusPage(s, [{ ...incident, public: false }]);
    expect(page.incidents).toEqual([]);
  });
});
