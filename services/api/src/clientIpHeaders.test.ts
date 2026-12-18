/**
 * Debug log of the client-IP headers the API receives (input for the API_CLIENT_IP_HEADER decision, see
 * infra/railway/README.md "Client address behind the edge"). It must log header names and shape only, once for
 * ordinary traffic, and TEST-NET-1 probes at most once a minute.
 */
import { describe, it, expect, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb } from '@omega/indexer';
import { createApiServer } from './server.ts';

const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

async function start() {
  const lines: Record<string, unknown>[] = [];
  let now = 1_000_000;
  const s = createApiServer(openDb(':memory:'), { defaultChainId: 31337, chains: [31337], rateLimitRps: 1000, rateLimitBurst: 1000, log: (l) => lines.push(l), now: () => now });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const get = (headers: Record<string, string> = {}) => fetch(base + '/v1/health', { headers }).then((r) => r.status);
  const debug = () => lines.filter((l) => l.msg === 'client_ip_headers');
  return { get, debug, lines, tick: (ms: number) => (now += ms) };
}

describe('client-IP header debug log', () => {
  it('logs nothing for direct requests (e.g. the platform health check)', async () => {
    const t = await start();
    expect(await t.get()).toBe(200);
    expect(t.debug()).toEqual([]);
  });

  it('logs the first proxied request once: names, entry counts, IP parse counts; never an address', async () => {
    const t = await start();
    await t.get();
    await t.get({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.4, 203.0.113.7', 'forwarded': 'for="[2001:db8::1]:4711";proto=https, for=203.0.113.7' });
    await t.get({ 'x-real-ip': '203.0.113.8' });
    const d = t.debug();
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      level: 'debug',
      kind: 'traffic',
      peer: 'loopback',
      probe: false,
      keyedBy: 'socket',
      headers: {
        'x-real-ip': { entries: 1, ips: 1, testNet: [false] },
        'x-forwarded-for': { entries: 2, ips: 2, testNet: [false, false] },
        forwarded: { entries: 2, ips: 2, testNet: [false, false] },
      },
    });
    const all = JSON.stringify(t.lines);
    for (const ip of ['203.0.113', '198.51.100', '2001:db8']) expect(all).not.toContain(ip);
  });

  it('logs a TEST-NET-1 probe even after traffic was logged, at most once a minute', async () => {
    const t = await start();
    await t.get({ 'x-forwarded-for': '203.0.113.7' });
    await t.get({ 'x-real-ip': '192.0.2.1', 'x-forwarded-for': '192.0.2.2, 203.0.113.7' });
    await t.get({ 'x-real-ip': '192.0.2.1' });
    t.tick(61_000);
    await t.get({ 'x-real-ip': 'not-an-ip', 'x-forwarded-for': '192.0.2.2' });
    const d = t.debug();
    expect(d.map((l) => l.kind)).toEqual(['traffic', 'probe', 'probe']);
    expect(d[1]).toMatchObject({ probe: true, headers: { 'x-real-ip': { entries: 1, ips: 1, testNet: [true] }, 'x-forwarded-for': { entries: 2, testNet: [true, false] } } });
    expect(d[2]).toMatchObject({ headers: { 'x-real-ip': { entries: 1, ips: 0, testNet: [false] }, 'x-forwarded-for': { entries: 1, testNet: [true] } } });
    expect(JSON.stringify(t.lines)).not.toContain('192.0.2');
  });
});
