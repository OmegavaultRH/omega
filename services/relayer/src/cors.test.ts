import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createRelayer } from './relayer.ts';
import { createServer, parseCorsOrigins } from './server.ts';
import { createLogger } from './log.ts';
import { memoryStore } from './store.ts';
import type { RelayerChain } from './chain.ts';

// Synthetic addresses only.
const POOL = '0x00000000000000000000000000000000000a0011';
let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function start(corsOrigins?: string[]) {
  const relayer = createRelayer({ poolAllowlist: [POOL], processor: '0x00000000000000000000000000000000000c0001', feeRecipient: '0x00000000000000000000000000000000000c0002', minFee: 0n, tokens: [] }, {} as RelayerChain, memoryStore(), createLogger(() => undefined));
  server = createServer(relayer, createLogger(() => undefined), corsOrigins ? { corsOrigins } : {});
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('CORS (browser clients of the local relay)', () => {
  it('only exact local origins survive parsing', () => {
    expect(parseCorsOrigins('http://127.0.0.1:3214, http://localhost:3200,https://evil.example,http://127.0.0.1.evil.example:80,*')).toEqual(['http://127.0.0.1:3214', 'http://localhost:3200']);
    expect(parseCorsOrigins(undefined)).toEqual([]);
  });

  it('default: no CORS headers and preflight refused', async () => {
    const base = await start();
    const r = await fetch(`${base}/v1/health`, { headers: { origin: 'http://127.0.0.1:3214' } });
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
    const p = await fetch(`${base}/v1/jobs`, { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:3214' } });
    expect(p.status).toBe(403);
  });

  it('allowlisted origin: preflight and responses (including errors) carry the headers; others do not', async () => {
    const base = await start(['http://127.0.0.1:3214', 'https://not-local.example']);
    const p = await fetch(`${base}/v1/jobs`, { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:3214', 'access-control-request-headers': 'authorization,content-type' } });
    expect(p.status).toBe(204);
    expect(p.headers.get('access-control-allow-headers')).toMatch(/authorization/);
    const q = await fetch(`${base}/v1/quote?pool=${POOL}`, { headers: { origin: 'http://127.0.0.1:3214' } });
    expect(q.status).toBe(200);
    expect(q.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3214');
    const e = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { origin: 'http://127.0.0.1:3214' } });
    expect(e.status).toBe(401);
    expect(e.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3214');
    const other = await fetch(`${base}/v1/health`, { headers: { origin: 'https://not-local.example' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });
});
