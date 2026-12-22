/**
 * omega_approvals_scan over the RPC: it must reach the latest block. Robinhood Chain's finalized block trails the head
 * by about 20 minutes, and an approval signed in those minutes is the one a user most needs to see. A local stub
 * JSON-RPC server stands in for the node; no network.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeAbiParameters, maxUint256, pad } from 'viem';
import { createTools } from './tools.ts';
import { scanSpan } from './actions.ts';

const OWNER = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x2222222222222222222222222222222222222222';
const SPENDER = '0x3333333333333333333333333333333333333333';
const LATEST = 1_000_000n;
const FINALIZED = LATEST - 9_000n;
const APPROVAL_BLOCK = LATEST - 100n; // after the finalized block
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const hex = (n: bigint) => `0x${n.toString(16)}`;

let server: http.Server;
let url = '';
const logRanges: [bigint, bigint][] = [];

function answer(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'eth_chainId':
      return hex(4663n);
    case 'eth_blockNumber':
      return hex(LATEST);
    case 'eth_getBlockByNumber': {
      const n = params[0] === 'finalized' || params[0] === 'safe' ? FINALIZED : params[0] === 'latest' ? LATEST : BigInt(params[0] as string);
      return { number: hex(n), hash: pad(hex(n) as `0x${string}`), timestamp: hex(1_800_000_000n), parentHash: pad('0x1'), transactions: [] };
    }
    case 'eth_getLogs': {
      const f = params[0] as { fromBlock: string; toBlock: string };
      const from = BigInt(f.fromBlock);
      const to = BigInt(f.toBlock);
      logRanges.push([from, to]);
      if (APPROVAL_BLOCK < from || APPROVAL_BLOCK > to) return [];
      return [{ address: TOKEN, topics: [APPROVAL_TOPIC, pad(OWNER), pad(SPENDER)], data: pad(hex(maxUint256) as `0x${string}`), blockNumber: hex(APPROVAL_BLOCK), transactionHash: pad('0xabc'), logIndex: '0x0', blockHash: pad('0x1'), transactionIndex: '0x0', removed: false }];
    }
    case 'eth_getCode':
      return String(params[0]).toLowerCase() === TOKEN ? '0x6000' : '0x';
    case 'eth_call': {
      const data = String((params[0] as { data: string }).data).slice(0, 10);
      if (data === '0xdd62ed3e') return encodeAbiParameters([{ type: 'uint256' }], [maxUint256]); // allowance
      if (data === '0x313ce567') return encodeAbiParameters([{ type: 'uint8' }], [18]); // decimals
      if (data === '0x95d89b41' || data === '0x06fdde03') return encodeAbiParameters([{ type: 'string' }], ['TKN']); // symbol, name
      throw new Error(`unexpected eth_call ${data}`);
    }
    default:
      throw new Error(`unexpected ${method}`);
  }
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (m: { id: number; method: string; params?: unknown[] }) => {
        try {
          return { jsonrpc: '2.0', id: m.id, result: answer(m.method, m.params ?? []) };
        } catch (e) {
          return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: (e as Error).message } };
        }
      };
      const msg = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('omega_approvals_scan (rpc)', () => {
  it('scans up to the latest block and finds an approval newer than the finalized block', async () => {
    const tools = createTools({ rpcUrl: url, fetchFn: async () => { throw new Error('no explorer in this test'); } });
    const r = (await tools.approvalsScan({ owner: OWNER, source: 'rpc', blocks: 50_000 })) as { count: number; approvals: { spender: string; allowance: unknown }[]; source: string };
    expect(logRanges.length).toBeGreaterThan(0);
    expect(logRanges.at(-1)![1]).toBe(LATEST);
    expect(r.source).toContain(`..${LATEST}`);
    expect(r.count).toBe(1);
    expect(r.approvals[0]).toMatchObject({ spender: '0x3333333333333333333333333333333333333333', allowance: 'unlimited' });
  });
});

describe('scan span wording', () => {
  it('says hour or hours as the block count needs', () => {
    expect(scanSpan(250_000)).toBe('about 7 hours');
    expect(scanSpan(20_000)).toBe('about 1 hour');
    expect(scanSpan(5_000)).toBe('under an hour');
  });
});
