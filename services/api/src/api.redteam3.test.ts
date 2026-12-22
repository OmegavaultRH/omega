/**
 * Red team round 3 (2026-12-15), track C: API. Local only, in-memory database, synthetic events.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { FEE_SCHEDULE } from '@omega/domain/fees';
import { openDb, registerSources, type Db } from '@omega/indexer';
import { createApiServer } from './server.ts';

const LIVE_FEE_CONFIG = '0x63380b032f05cfe174beb0e70c843870c8f67ad2';
const DEPLOY_BLOCK = 138842158n;

describe('RT3-API-01: /v1/fees right after a restart, before the indexer read the constructor events', () => {
  let db: Db;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    db = openDb(':memory:');
    // What the indexer does on start: register the source with a checkpoint at start - 1, before any page is read.
    registerSources(db, [{ id: '4663:OmegaFeeConfig', chainId: 4663, address: LIVE_FEE_CONFIG, contract: 'OmegaFeeConfig', kind: 'economics', startBlock: DEPLOY_BLOCK, external: false } as never]);
    server = createApiServer(db, { defaultChainId: 4663, rateLimitRps: 1000, rateLimitBurst: 1000, log: () => {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;

  it('says "deployment-start" with the deployed rates, never "onchain-events" with no rows (= no fees)', async () => {
    const f = await get('/v1/fees?chain=4663');
    expect(f.source).toBe('deployment-start');
    expect(f.charged).toBe(true);
    expect(f.address).toBe(LIVE_FEE_CONFIG);
    expect(f.rows.length).toBe(FEE_SCHEDULE.filter((e) => !e.addOn).length);
    expect(f.rows.find((r: any) => r.key === 'SWAP_STANDARD').bps).toBe(30);
  });

  it('refuted: query parameters reach SQL only as bound values (hoodlock stats, fees, receipts)', async () => {
    for (const p of [
      "/v1/hoodlock/stats?chain=4663'%20OR%201=1--",
      '/v1/hoodlock/stats?chain=4663;DROP%20TABLE%20events',
      '/v1/fees?chain=1e3',
      '/v1/revenue/receipts?chain=4663&limit=1%20UNION%20SELECT%201',
      '/v1/hoodlock/stats?chain=4663&extra=1',
    ]) {
      const r = await fetch(base + p);
      expect(r.status, p).toBe(400);
      await r.text();
    }
    expect((await fetch(base + '/v1/hoodlock/stats?chain=4663')).status).toBe(200);
    expect((db.prepare('SELECT COUNT(*) AS n FROM sources').get() as { n: number }).n).toBe(1);
  });
});

describe('refuted: schema migration 4 is idempotent and atomic', () => {
  it('runs once, a second open applies nothing, and a failing migration leaves no partial state', async () => {
    const { migrate, schemaVersion } = await import('@omega/indexer');
    const db = openDb(':memory:');
    expect(schemaVersion(db)).toBe(5);
    expect(migrate(db)).toEqual([]);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('events_hoodlock_by_id', 'events_feecollector_by_key')").all();
    expect(idx).toHaveLength(2);
    // A broken next migration: the first statement must be rolled back with the failure, version not recorded.
    expect(() => migrate(db, [{ version: 6, name: 'broken', sql: 'CREATE TABLE t6 (x INTEGER); SELECT * FROM no_such_table;' }])).toThrow();
    expect(schemaVersion(db)).toBe(5);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 't6'").get()).toBeUndefined();
  });
});
