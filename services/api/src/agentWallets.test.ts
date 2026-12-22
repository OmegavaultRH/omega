/**
 * /v1/agent-wallets/*: an owner's agent wallets, a v2 wallet's requests and notes, from the indexer's agent wallet
 * sources (deployments file → factories → v2 wallets discovered from WalletCreated). Includes red-team style input
 * tests: every malformed path or query answers 400/404, never 500, and addresses never reach the access log.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Abi, Hex } from 'viem';
import { openDb, runIndexer, FakeChain, loadEnv, sourcesForRun, AGENT_ABIS, type Db } from '@omega/indexer';
import type { DeploymentsFile } from '@omega/chain';
import { createApiServer } from './server.ts';
import * as AW from './agentWallets.ts';
import { agentPage, AgentWalletEntry, AgentProposalEntry, AgentNoteEntry } from '@omega/sdk';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const h32 = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const A = (x: unknown) => x as Abi;
const F1 = addr(0xf1);
const F2 = addr(0xf2);
const W1 = addr(0x1111); // v1 wallet
const W2 = addr(0x2222); // v2 wallet
const W3 = addr(0x3333); // second v2 wallet, other owner
const OWNER = addr(0xabcdef);
const OTHER = addr(0x0b);
const AGENT = addr(0xa9);
const CALLDATA = '0xa9059cbb000000000000000000000000000000000000000000000000000000000000dead';
const W = A(AGENT_ABIS.OmegaAgentWalletV2);
const proposed = (wallet: Hex, n: number) => ({ address: wallet, abi: W, eventName: 'Proposed', args: { hash: h32(0x900 + n), agent: AGENT, id: BigInt(n), expiresAt: 1_800_000_000n + BigInt(n), calls: [{ target: addr(0x70), value: 0n, data: CALLDATA }] } });

let db: Db;
let server: Server;
let base: string;
let dir: string;
const chain = new FakeChain(31337);
const logLines: string[] = [];
let createdBlock: bigint;
let proposedTx: string;

async function get(path: string, init: RequestInit = {}) {
  const r = await fetch(base + path, init);
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: r.status, headers: r.headers, body, text };
}

beforeAll(async () => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'omega-agents-api-'));
  const file = join(dir, 'omega.json');
  const dep: DeploymentsFile = {
    format: 'omega-deployments/1', chainId: 31337, deployer: addr(0xde9), planHash: h32(1), configSha256: h32(2), deployedAt: '2026-12-21T00:00:00Z',
    contracts: { agentWalletFactory: F1, agentWalletFactoryV2: F2 },
    transactions: [
      { step: 1, nonce: 0, hash: h32(3), block: 2, label: 'v1', contractAddress: F1 },
      { step: 1, nonce: 1, hash: h32(4), block: 3, label: 'v2', contractAddress: F2 },
    ],
  };
  writeFileSync(file, JSON.stringify(dep));
  const env = loadEnv({ INDEXER_CHAIN_ID: '31337', INDEXER_OMEGA_DEPLOYMENTS: file });
  chain.mine(4);
  chain.mineWithLogs([{ address: F1, abi: A(AGENT_ABIS.OmegaAgentWalletFactory), eventName: 'WalletCreated', args: { wallet: W1, owner: OWNER, salt: h32(5), policyHash: h32(6) } }]);
  chain.mineWithLogs([
    { address: W2, abi: W, eventName: 'NoteSet', args: { note: 7n, allowed: true } },
    { address: W2, abi: W, eventName: 'NoteSet', args: { note: 2n ** 255n + 1n, allowed: true } },
    { address: F2, abi: A(AGENT_ABIS.OmegaAgentWalletFactoryV2), eventName: 'WalletCreated', args: { wallet: W2, owner: OWNER, salt: h32(7), policyHash: h32(8) } },
    { address: F2, abi: A(AGENT_ABIS.OmegaAgentWalletFactoryV2), eventName: 'WalletCreated', args: { wallet: W3, owner: OTHER, salt: h32(9), policyHash: h32(8) } },
  ]);
  createdBlock = chain.head;
  const b = chain.mineWithLogs([proposed(W2, 1), proposed(W2, 2), proposed(W2, 3), proposed(W2, 4), proposed(W3, 1)]);
  proposedTx = b.logs[0]!.transactionHash;
  chain.mineWithLogs([
    { address: W2, abi: W, eventName: 'ProposalApproved', args: { hash: h32(0x901), agent: AGENT } },
    { address: W2, abi: W, eventName: 'ProposalRejected', args: { hash: h32(0x902) } },
    { address: W2, abi: W, eventName: 'ProposalCancelled', args: { hash: h32(0x903) } },
    { address: W2, abi: W, eventName: 'NoteUsed', args: { note: 7n } },
    { address: W2, abi: W, eventName: 'NoteSet', args: { note: 8n, allowed: true } },
  ]);
  chain.mineWithLogs([{ address: W2, abi: W, eventName: 'NoteSet', args: { note: 8n, allowed: false } }]);
  chain.mine(2);
  const run = () => runIndexer({ db, rpc: chain, chainId: 31337, sources: sourcesForRun(env, db), cutoff: 'latest' });
  await run();
  await run(); // discovers the v2 wallets and backfills them from their creation block
  server = createApiServer(db, { defaultChainId: 31337, chains: [31337, 46630], rateLimitRps: 10_000, rateLimitBurst: 10_000, log: (l) => logLines.push(JSON.stringify(l)) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /v1/agent-wallets/:chain/owner/:owner', () => {
  it('lists the v1 and v2 wallets created for the owner, newest first, with factory, version and the creating transaction', async () => {
    const r = await get(`/v1/agent-wallets/31337/owner/${OWNER.toUpperCase().replace('0X', '0x')}`);
    expect(r.status).toBe(200);
    expect(r.body.chainId).toBe(31337);
    expect(r.body.items.map((i: any) => [i.wallet, i.factory, i.version])).toEqual([
      [W2, F2, 2],
      [W1, F1, 1],
    ]);
    expect(r.body.items[0].blockNumber).toBe(createdBlock.toString());
    expect(r.body.items[0].txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.body.nextCursor).toBeNull();
    expect(r.body.indexedTo).toBe(chain.head.toString());
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-data-freshness')).toContain(`indexedTo=${chain.head}`);
  });

  it('each item points at a real log: the txHash of the WalletCreated log in that block', async () => {
    const r = await get(`/v1/agent-wallets/31337/owner/${OWNER}`);
    const blk = chain.blocks.find((x) => x.number === createdBlock)!;
    const log = blk.logs.find((l) => l.address === F2 && l.topics[1]!.endsWith(W2.slice(2)))!;
    expect(r.body.items[0].txHash).toBe(log.transactionHash);
  });

  it('pages with limit and cursor; an owner without wallets gets an empty list', async () => {
    const p1 = await get(`/v1/agent-wallets/31337/owner/${OWNER}?limit=1`);
    expect(p1.body.items.map((i: any) => i.wallet)).toEqual([W2]);
    expect(p1.body.nextCursor).toEqual(expect.any(String));
    const p2 = await get(`/v1/agent-wallets/31337/owner/${OWNER}?limit=1&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((i: any) => i.wallet)).toEqual([W1]);
    expect(p2.body.nextCursor).toBeNull();
    const none = await get(`/v1/agent-wallets/31337/owner/${addr(0x5eed)}`);
    expect(none.status).toBe(200);
    expect(none.body.items).toEqual([]);
  });

  it('404 not_indexed on a served chain without indexed agent wallet factories', async () => {
    const r = await get(`/v1/agent-wallets/46630/owner/${OWNER}`);
    expect(r.status).toBe(404);
    expect(r.body.error.details.reason).toBe('not_indexed');
  });
});

describe('GET /v1/agent-wallets/:chain/:wallet/proposals', () => {
  it('lists requests newest first with the indexed status and no calldata', async () => {
    const r = await get(`/v1/agent-wallets/31337/${W2}/proposals`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: any) => [i.id, i.status])).toEqual([
      ['4', 'pending'],
      ['3', 'cancelled'],
      ['2', 'rejected'],
      ['1', 'executed'],
    ]);
    const first = r.body.items[3];
    expect(first).toEqual({ hash: h32(0x901), id: '1', agent: AGENT, expiresAt: '1800000001', blockNumber: (createdBlock + 1n).toString(), txHash: proposedTx, status: 'executed' });
    expect(r.text).not.toContain(CALLDATA.slice(2));
    expect(r.text).not.toContain('calls');
    expect(r.body.indexedTo).toBe(chain.head.toString());
    expect(r.headers.get('cache-control')).toBe('no-store');
    // Another wallet's requests are not mixed in.
    const w3 = await get(`/v1/agent-wallets/31337/${W3}/proposals`);
    expect(w3.body.items).toHaveLength(1);
    expect(w3.body.items[0].status).toBe('pending');
  });

  it('pages: statuses stay right across pages', async () => {
    const p1 = await get(`/v1/agent-wallets/31337/${W2}/proposals?limit=3`);
    expect(p1.body.items).toHaveLength(3);
    const p2 = await get(`/v1/agent-wallets/31337/${W2}/proposals?limit=3&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((i: any) => [i.id, i.status])).toEqual([['1', 'executed']]);
    expect(p2.body.nextCursor).toBeNull();
  });

  it('404 not_indexed for a v1 wallet, an unknown address and a factory', async () => {
    for (const w of [W1, addr(0x404), F2]) {
      const r = await get(`/v1/agent-wallets/31337/${w}/proposals`);
      expect(r.status, w).toBe(404);
      expect(r.body.error.details.reason).toBe('not_indexed');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });
});

describe('GET /v1/agent-wallets/:chain/:wallet/notes', () => {
  it('replays NoteSet / NoteUsed: allowed now, used ever, last change; uint256 notes as decimal strings', async () => {
    const r = await get(`/v1/agent-wallets/31337/${W2}/notes`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: any) => [i.note, i.allowed, i.used])).toEqual([
      ['8', false, false],
      ['7', false, true],
      [(2n ** 255n + 1n).toString(), true, false],
    ]);
    expect(r.body.items[1].blockNumber).toBe((createdBlock + 2n).toString());
    expect(r.body.items.every((i: any) => /^0x[0-9a-f]{64}$/.test(i.txHash))).toBe(true);
    const p1 = await get(`/v1/agent-wallets/31337/${W2}/notes?limit=2`);
    const p2 = await get(`/v1/agent-wallets/31337/${W2}/notes?limit=2&cursor=${p1.body.nextCursor}`);
    expect([...p1.body.items, ...p2.body.items]).toEqual(r.body.items);
    expect(p2.body.nextCursor).toBeNull();
    expect((await get(`/v1/agent-wallets/31337/${W1}/notes`)).status).toBe(404);
  });
});

describe('SDK contract', () => {
  it('every agent wallet response validates against the SDK schemas', async () => {
    expect(agentPage(AgentWalletEntry).safeParse((await get(`/v1/agent-wallets/31337/owner/${OWNER}`)).body).success).toBe(true);
    expect(agentPage(AgentProposalEntry).safeParse((await get(`/v1/agent-wallets/31337/${W2}/proposals`)).body).success).toBe(true);
    expect(agentPage(AgentNoteEntry).safeParse((await get(`/v1/agent-wallets/31337/${W2}/notes`)).body).success).toBe(true);
  });
});

describe('agent wallet read models', () => {
  it('answer the same without the migration 5 indexes (older schema)', () => {
    const before = [AW.agentWalletsOf(db, 31337, OWNER, 100), AW.agentWalletProposals(db, 31337, W2, 100), AW.agentWalletNotes(db, 31337, W2, 100)];
    const copy = openDb(':memory:');
    // Same data in a DB without the two indexes.
    const rows = (t: string) => db.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
    for (const t of ['sources', 'checkpoints', 'events']) {
      for (const r of rows(t)) copy.prepare(`INSERT INTO ${t} (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...(Object.values(r) as never[]));
    }
    copy.exec('DROP INDEX events_agent_wallets_by_owner; DROP INDEX events_agent_wallet_by_address;');
    expect([AW.agentWalletsOf(copy, 31337, OWNER, 100), AW.agentWalletProposals(copy, 31337, W2, 100), AW.agentWalletNotes(copy, 31337, W2, 100)]).toEqual(before);
  });

  it('use the agent wallet indexes when present', () => {
    const plan = (sql: string, ...p: unknown[]) => JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(p as never[])));
    expect(plan(`SELECT 1 FROM events INDEXED BY events_agent_wallets_by_owner WHERE chain_id = ? AND json_extract(args, '$.owner') = ? AND name = 'WalletCreated'`, 31337, OWNER)).toContain('events_agent_wallets_by_owner');
    expect(plan(`SELECT 1 FROM events INDEXED BY events_agent_wallet_by_address WHERE chain_id = ? AND address = ? AND contract = 'OmegaAgentWalletV2' AND name = 'Proposed'`, 31337, W2)).toContain('events_agent_wallet_by_address');
  });
});

describe('red team: malformed agent wallet requests', () => {
  it('rejects bad chains, addresses, query parameters and cursors with 400 (never 500)', async () => {
    const bad = [
      `/v1/agent-wallets/8453/owner/${OWNER}`, // chain not served
      `/v1/agent-wallets/0x7a69/owner/${OWNER}`,
      `/v1/agent-wallets/031337/owner/${OWNER}`,
      `/v1/agent-wallets/-1/owner/${OWNER}`,
      `/v1/agent-wallets/1e3/owner/${OWNER}`,
      `/v1/agent-wallets/31337.0/owner/${OWNER}`,
      `/v1/agent-wallets/99999999999999999999/owner/${OWNER}`,
      `/v1/agent-wallets/31337/owner/abc`,
      `/v1/agent-wallets/31337/owner/${OWNER.slice(0, 41)}`,
      `/v1/agent-wallets/31337/owner/${OWNER}0`,
      `/v1/agent-wallets/31337/owner/${OWNER.slice(2)}`,
      `/v1/agent-wallets/31337/owner/0x${'g'.repeat(40)}`,
      `/v1/agent-wallets/31337/owner/${OWNER}%00`,
      `/v1/agent-wallets/31337/owner/${OWNER}'%20OR%201=1--`,
      `/v1/agent-wallets/31337/owner/%E0%A4%A`,
      `/v1/agent-wallets/31337/owner/proposals`,
      `/v1/agent-wallets/31337/${W2}/proposals?limit=0`,
      `/v1/agent-wallets/31337/${W2}/proposals?limit=501`,
      `/v1/agent-wallets/31337/${W2}/proposals?limit=abc`,
      `/v1/agent-wallets/31337/${W2}/proposals?limit=1&limit=2`,
      `/v1/agent-wallets/31337/${W2}/proposals?cursor=not-a-cursor!`,
      `/v1/agent-wallets/31337/${W2}/proposals?cursor=${Buffer.from('1:01').toString('base64url')}`,
      `/v1/agent-wallets/31337/${W2}/proposals?chain=31337`,
      `/v1/agent-wallets/31337/${W2}/notes?status=pending`,
      `/v1/agent-wallets/31337/${W2}%2Fproposals/notes`,
    ];
    for (const p of bad) {
      const r = await get(p);
      expect(r.status, p).toBe(400);
      expect(r.body.error.code, p).toBe('invalid_request');
    }
  });

  it('unknown sub-routes are 404, writes are 405, HEAD and preflight work', async () => {
    expect((await get(`/v1/agent-wallets/31337/${W2}/calls`)).status).toBe(404);
    expect((await get(`/v1/agent-wallets/31337/${W2}`)).status).toBe(404);
    expect((await get(`/v1/agent-wallets/31337/${W2}/proposals/extra`)).status).toBe(404);
    expect((await get(`/v1/agent-wallets/31337/${W2}/proposals`, { method: 'POST' })).status).toBe(405);
    const h = await fetch(`${base}/v1/agent-wallets/31337/${W2}/proposals`, { method: 'HEAD' });
    expect(h.status).toBe(200);
    expect(await h.text()).toBe('');
    const o = await fetch(`${base}/v1/agent-wallets/31337/${W2}/proposals`, { method: 'OPTIONS', headers: { origin: 'https://app.example' } });
    expect(o.status).toBe(204);
    expect(o.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
  });

  it('never logs path addresses: only the route template', () => {
    const text = logLines.join('\n').toLowerCase();
    for (const a of [OWNER, W1, W2, W3]) expect(text).not.toContain(a.slice(2));
    expect(text).toContain('/v1/agent-wallets/:chain/owner/:owner');
    expect(text).toContain('/v1/agent-wallets/:chain/:wallet/proposals');
    expect(text).toContain('/v1/agent-wallets/:chain/:wallet/notes');
  });
});
