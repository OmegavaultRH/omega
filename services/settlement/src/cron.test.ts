/** The scheduled settlement job (infra/railway/settlement): gated/not-deployed are clean exits; roots are cross-checked. */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareRoots } from './crosscheck.ts';
import type { EpochRow } from './epochs.ts';

const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
const row = (epoch: number, root: string): EpochRow => ({ chainId: 4663, distributor: '0x' + '1'.repeat(40), epoch, status: 'computed', root, snapshotHash: '0x', totalWeight: '1', fromBlock: 0, toBlock: 1, toBlockHash: '0x', codeVersion: 'x', computedAt: '2026-12-15T00:00:00Z' });
const R = (n: number) => '0x' + n.toString(16).padStart(64, '0');

describe('settlement cron', () => {
  it('before launch (chain 46630, no deployment): epochs gated, reconcile not deployed, exit 0 with one JSON summary line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omega-cron-'));
    try {
      const env = { PATH: process.env.PATH ?? '', OMEGA_DB_PATH: join(dir, 'db.sqlite'), SETTLEMENT_CHAIN_ID: '46630', SETTLEMENT_OUT_DIR: join(dir, 'out') };
      const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) =>
        execFile(process.execPath, [cli, 'cron'], { env, timeout: 30_000 }, (err, out) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: out })),
      );
      expect(code).toBe(0);
      const s = JSON.parse(stdout.trim().split('\n').pop()!);
      expect(s.job).toBe('settlement-cron');
      expect(s.epochs.status).toBe('gated');
      expect(s.reconcile.status).toBe('not_deployed');
      expect(s.crosscheck).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('live 4663 deployment: epochs open (policy approved, official $OMEGA), reconcile runs against the published contracts (buyback executor and burn checker read on chain)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omega-cron-'));
    const methods: string[] = [];
    // Local stub RPC (never the real network): answers the finalized-block read; any other call fails the test.
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const one = (x: { id: number; method: string }) => {
          methods.push(x.method);
          if (x.method === 'eth_getBlockByNumber') return { jsonrpc: '2.0', id: x.id, result: { number: '0x846a5a0', hash: '0x' + 'ab'.repeat(32), parentHash: '0x' + 'cd'.repeat(32), timestamp: '0x6b2a1f2f', nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1', gasUsed: '0x0', miner: '0x' + '0'.repeat(40), extraData: '0x', baseFeePerGas: '0x1', logsBloom: '0x' + '0'.repeat(512), transactionsRoot: '0x' + '0'.repeat(64), stateRoot: '0x' + '0'.repeat(64), receiptsRoot: '0x' + '0'.repeat(64), sha3Uncles: '0x' + '0'.repeat(64), size: '0x1', totalDifficulty: '0x0', transactions: [], uncles: [] } };
          if (x.method === 'eth_call') return { jsonrpc: '2.0', id: x.id, result: '0x' + '0'.repeat(64) };
          return { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: `unexpected ${x.method}` } };
        };
        const j = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const env = { PATH: process.env.PATH ?? '', OMEGA_DB_PATH: join(dir, 'db.sqlite'), SETTLEMENT_CHAIN_ID: '4663', SETTLEMENT_OUT_DIR: join(dir, 'out'), SETTLEMENT_RPC_URL: rpc };
      const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) =>
        execFile(process.execPath, [cli, 'cron'], { env, timeout: 30_000 }, (err, out) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: out })),
      );
      expect(code).toBe(0);
      const s = JSON.parse(stdout.trim().split('\n').pop()!);
      expect(s.epochs.status).not.toBe('gated');
      expect(s.reconcile).toEqual({ status: 'ran', block: String(0x846a5a0), discrepancies: 0 });
      // Nothing indexed yet: the finalized block, then the four buyback / burn totals (BuybackExecutor, BurnVerifier).
      expect(methods).toEqual(['eth_getBlockByNumber', 'eth_call', 'eth_call', 'eth_call', 'eth_call']);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compareRoots: equal roots pass; a different computed or on-chain root is a mismatch; vetoed roots are ignored', () => {
    const local = [row(3, R(3)), row(2, R(2)), row(2, R(99)), row(1, R(1))];
    const api = [
      { epoch: 3, computed: { root: R(3).toUpperCase().replace('0X', '0x') }, onchainRoot: null },
      { epoch: 2, computed: { root: R(2) }, onchainRoot: { root: R(7), vetoed: true } },
      { epoch: 1, computed: { root: R(5) }, onchainRoot: { root: R(6), vetoed: false } },
      { epoch: 0, computed: { root: R(0) } },
      { nonsense: true },
    ];
    const c = compareRoots(local, api);
    expect(c.compared).toBe(3);
    expect(c.onlyApi).toEqual([0]);
    expect(c.mismatches).toEqual([
      { epoch: 1, local: R(1), api: R(5), which: 'computed' },
      { epoch: 1, local: R(1), api: R(6), which: 'onchain' },
    ]);
  });
});
