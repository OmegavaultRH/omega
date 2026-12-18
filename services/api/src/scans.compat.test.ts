/**
 * Aggregate read paths moved off "load every event, JSON.parse each, loop in JS": revenue summary, epochs and
 * activity now stream only the fields they use (SQL json_extract, time window in SQL), and receipts look up the
 * settle/refund status of the page's keys only. Their output must not change by one byte: `scans.golden.json`
 * holds the sha256 of every case as produced by the pre-change data.ts on the same fixture.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as D from './data.ts';
import { FIXTURE_CHAIN, FIXTURE_NOW, scanCases, scansFixture } from './scans.fixture.ts';

const golden = JSON.parse(readFileSync(new URL('./scans.golden.json', import.meta.url), 'utf8')) as { cases: Record<string, { sha256: string; bytes: number }> };

beforeAll(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date(FIXTURE_NOW) }));
afterAll(() => vi.useRealTimers());

describe('streamed aggregates are byte-compatible with the former JS replay', () => {
  it('every case matches the golden hash (revenue summary × periods/ranges, every receipts page, epochs, activity)', () => {
    const out = scanCases(D, scansFixture());
    expect(Object.keys(out).sort()).toEqual(Object.keys(golden.cases).sort());
    for (const [k, v] of Object.entries(out)) {
      expect({ k, bytes: Buffer.byteLength(v), sha256: createHash('sha256').update(v).digest('hex') }).toEqual({ k, ...golden.cases[k] });
    }
  });

  it('receipts look up status for the page keys only, through the partial key index', () => {
    const db = scansFixture();
    const sql: string[] = [];
    const proxy = new Proxy(db, { get: (t, k) => (k === 'prepare' ? (s: string) => (sql.push(s), t.prepare(s)) : typeof Reflect.get(t, k) === 'function' ? (Reflect.get(t, k) as Function).bind(t) : Reflect.get(t, k)) });
    D.receipts(proxy, FIXTURE_CHAIN, 5);
    const q = sql.find((s) => s.includes('json_each'))!;
    expect(q).toBeDefined();
    const plan = (db.prepare('EXPLAIN QUERY PLAN ' + q).all('["0x01"]', FIXTURE_CHAIN) as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan).toContain('SEARCH e USING INDEX events_feecollector_by_key');
    expect(plan).not.toContain('events_by_block');
    // No unbounded settle/refund replay any more.
    expect(sql.some((s) => /name IN \(\?,\?\)/.test(s) && !s.includes('LIMIT'))).toBe(false);
  });

  it('receipts without the migration-4 key index (older schema) give the same pages', () => {
    const db = scansFixture();
    const want = JSON.stringify(D.receipts(db, FIXTURE_CHAIN, 100_000));
    db.exec('DROP INDEX events_feecollector_by_key');
    expect(JSON.stringify(D.receipts(db, FIXTURE_CHAIN, 100_000))).toBe(want);
  });

  it('aggregate scans keep the forced per-contract index (red team SVC-04) and never select whole rows', () => {
    const db = scansFixture();
    const sql: string[] = [];
    const proxy = new Proxy(db, { get: (t, k) => (k === 'prepare' ? (s: string) => (sql.push(s), t.prepare(s)) : typeof Reflect.get(t, k) === 'function' ? (Reflect.get(t, k) as Function).bind(t) : Reflect.get(t, k)) });
    D.revenueSummary(proxy, FIXTURE_CHAIN, '24h');
    D.activity(proxy, FIXTURE_CHAIN);
    D.epochs(proxy, FIXTURE_CHAIN);
    const scans = sql.filter((s) => s.includes('json_extract(args') && s.includes('ORDER BY block_number, log_index'));
    expect(scans.length).toBeGreaterThanOrEqual(8);
    for (const s of scans) {
      expect(s).toContain('INDEXED BY events_by_contract');
      expect(s).not.toContain('SELECT *');
    }
    expect(scans.some((s) => s.includes('block_timestamp >= ?'))).toBe(true);
  });
});
