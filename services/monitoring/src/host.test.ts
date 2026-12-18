/** Private-network hosting (infra/railway/monitoring): exact private host names only; /health answers any Host. */
import { describe, it, expect } from 'vitest';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openDb } from '@omega/indexer';
import { createMonitorServer, isAllowedHost } from './server.ts';

function get(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    r.on('error', reject);
    r.end();
  });
}

describe('monitoring host allowlist', () => {
  it('accepts loopback and listed private names only', () => {
    expect(isAllowedHost('127.0.0.1:3501')).toBe(true);
    expect(isAllowedHost('monitoring.railway.internal:3501')).toBe(false);
    expect(isAllowedHost('monitoring.railway.internal:3501', ['monitoring.railway.internal'])).toBe(true);
    expect(isAllowedHost('evil.monitoring.railway.internal', ['monitoring.railway.internal'])).toBe(false);
    expect(isAllowedHost('attacker.example', ['monitoring.railway.internal'])).toBe(false);
    expect(isAllowedHost(undefined, ['monitoring.railway.internal'])).toBe(false);
  });

  it('serves /health to any Host (platform probes) but /ops/* only to allowed hosts', async () => {
    const db = openDb(':memory:');
    const s = createMonitorServer({ db, config: { rpcTargets: [], rules: { rules: [] } as never, version: { service: 't', codeHash: 'x' }, environment: 'local' }, incidentsPath: '/nonexistent/incidents.json', allowedHosts: ['monitoring.railway.internal'] });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as AddressInfo).port;
    try {
      expect(await get(port, '/health', 'healthcheck.railway.app')).toBe(200);
      expect(await get(port, '/ops/roles', 'healthcheck.railway.app')).toBe(421);
      expect(await get(port, '/ops/roles', 'monitoring.railway.internal:3501')).toBe(200);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});
