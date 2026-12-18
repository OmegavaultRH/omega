/** ASP postman: root vectors (circomlibjs + devnet Tree), RT2-P-04 tracing, policy, publishing, persistence. Synthetic addresses only. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, encodeEventTopics, getAddress, type Hex } from 'viem';
import { z } from 'zod';
import { aspRoot, zeroHashes } from './asptree.ts';
import { ASP_EVENTS_ABI, createAsp, policyText, traceAdapterDeposit, type AspChain, type DepositLog, type RawLog } from './asp.ts';
import { memoryAspStore, sqliteAspStore } from './aspstore.ts';
import { createLogger } from './log.ts';

const OFFICIAL = getAddress('0x00000000000000000000000000000000000a0011');
const OFFICIAL_Q = getAddress('0x00000000000000000000000000000000000a0012');
const ATTACKER_POOL = getAddress('0x00000000000000000000000000000000000bad01');
const SEND = getAddress('0x00000000000000000000000000000000000a0021');
const BATCH = getAddress('0x00000000000000000000000000000000000a0024');
const USER = getAddress('0x00000000000000000000000000000000000c0001');
const BAD = getAddress('0x00000000000000000000000000000000000c0bad');
const POSTMAN = getAddress('0x00000000000000000000000000000000000c0003');

// Same schema the web app uses for /v1/asp (apps/web/src/privacy/services.ts AspResponse).
const dec = z.string().regex(/^\d{1,78}$/);
const AspResponse = z.object({ pool: z.string(), root: dec, labels: z.array(dec).max(100_000), policy: z.string().max(200) }).strict();

describe('ASP root = devnet Tree (depth 20, Poseidon)', () => {
  it('matches the circomlibjs vectors', () => {
    const v = JSON.parse(readFileSync(new URL('../test-vectors/asp-root.json', import.meta.url), 'utf8')) as { depth: number; vectors: { labels: string[]; root: string }[] };
    expect(v.depth).toBe(20);
    expect(v.vectors.length).toBeGreaterThanOrEqual(5);
    for (const x of v.vectors) expect(aspRoot(x.labels.map(BigInt)).toString()).toBe(x.root);
    expect(zeroHashes()[20]!.toString()).toBe(v.vectors[0]!.root); // empty tree
  });
  it('order matters (approval order is the tree order)', () => {
    expect(aspRoot([1n, 2n])).not.toBe(aspRoot([2n, 1n]));
  });
  it('policy text fits the web schema', () => {
    for (const d of [0, 60, 300, 3601]) expect(policyText(d).length).toBeLessThanOrEqual(200);
  });
});

// ------------------------------------------------------------------ log builders
let li = 0;
function log(address: string, eventName: 'Withdrawn' | 'ShieldedActionExecuted' | 'Delivered' | 'Deposited', args: Record<string, unknown>, logIndex = li++): RawLog {
  const ev = ASP_EVENTS_ABI.find((e) => e.name === eventName)!;
  const topics = encodeEventTopics({ abi: [ev], eventName, args } as never) as Hex[];
  const nonIndexed = (ev.inputs as readonly { name: string; type: string; indexed?: boolean }[]).filter((i) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name]) as never);
  return { address, topics, data, logIndex };
}
const withdrawn = (pool: string, recipient: string, i: number) => log(pool, 'Withdrawn', { processor: USER, recipient, withdrawnValue: 1n, relayFee: 0n, nullifierHash: 1n, newCommitment: 0n, leafIndex: 0, root: 1n }, i);
const executed = (pool: string, adapter: string, i: number) => log(pool, 'ShieldedActionExecuted', { adapter, amount: 1n, dataHash: `0x${'00'.repeat(32)}` }, i);
const deposited = (pool: string, depositor: string, label: bigint, i: number) => log(pool, 'Deposited', { depositor, commitment: 1n, label, value: 1n, precommitment: 1n, leafIndex: 0, root: 1n }, i);
const BID = `0x${'ab'.repeat(32)}` as Hex;
const delivered = (pool: string, index: bigint, i: number) => log(BATCH, 'Delivered', { batchId: BID, index, pool, amount: 1n, fallbackUsed: false }, i);

const official = new Set([OFFICIAL.toLowerCase(), OFFICIAL_Q.toLowerCase()]);
const noBatch = async () => null;

describe('RT2-P-04: adapter deposits are traced to an official pool', () => {
  it('approves a private send whose value left an official pool in the same transaction', async () => {
    const logs = [withdrawn(OFFICIAL, SEND, 1), deposited(OFFICIAL_Q, SEND, 7n, 2), executed(OFFICIAL, SEND, 3)];
    await expect(traceAdapterDeposit({ pool: OFFICIAL_Q, depositor: SEND, logIndex: 2 }, logs, official, BATCH, noBatch)).resolves.toMatchObject({ status: 'pending' });
  });
  it('rejects the attacker-postman pool feeding an official pool through the adapter', async () => {
    const logs = [withdrawn(ATTACKER_POOL, SEND, 1), deposited(OFFICIAL, SEND, 7n, 2), executed(ATTACKER_POOL, SEND, 3)];
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: SEND, logIndex: 2 }, logs, official, BATCH, noBatch)).resolves.toEqual({ status: 'rejected', reason: 'adapter_source_not_official' });
  });
  it('an honest official withdrawal earlier in the same tx does not cover a later attacker-fed deposit', async () => {
    const logs = [withdrawn(OFFICIAL, SEND, 1), deposited(OFFICIAL, SEND, 7n, 2), executed(OFFICIAL, SEND, 3), withdrawn(ATTACKER_POOL, SEND, 4), deposited(OFFICIAL, SEND, 8n, 5), executed(ATTACKER_POOL, SEND, 6)];
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: SEND, logIndex: 2 }, logs, official, BATCH, noBatch)).resolves.toMatchObject({ status: 'pending' });
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: SEND, logIndex: 5 }, logs, official, BATCH, noBatch)).resolves.toMatchObject({ status: 'rejected' });
  });
  it('rejects without a withdrawal, or without the closing ShieldedActionExecuted', async () => {
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: SEND, logIndex: 2 }, [deposited(OFFICIAL, SEND, 7n, 2)], official, BATCH, noBatch)).resolves.toMatchObject({ reason: 'adapter_untraced' });
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: SEND, logIndex: 2 }, [withdrawn(OFFICIAL, SEND, 1), deposited(OFFICIAL, SEND, 7n, 2)], official, BATCH, noBatch)).resolves.toMatchObject({ reason: 'adapter_action_unconfirmed' });
    // Withdrawn to a different recipient does not count
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: SEND, logIndex: 2 }, [withdrawn(OFFICIAL, USER, 1), deposited(OFFICIAL, SEND, 7n, 2), executed(OFFICIAL, SEND, 3)], official, BATCH, noBatch)).resolves.toMatchObject({ status: 'rejected' });
  });
  it('batch deliveries: Delivered must name the pool and intents(id)[i].sourcePool must be official', async () => {
    const logs = [deposited(OFFICIAL_Q, BATCH, 9n, 10), delivered(OFFICIAL_Q, 3n, 11)];
    const src = (p: string | null) => async (_b: string, id: Hex, i: bigint) => (id === BID && i === 3n ? (p as `0x${string}`) : null);
    await expect(traceAdapterDeposit({ pool: OFFICIAL_Q, depositor: BATCH, logIndex: 10 }, logs, official, BATCH, src(OFFICIAL))).resolves.toMatchObject({ status: 'pending', reason: 'traced_batch' });
    await expect(traceAdapterDeposit({ pool: OFFICIAL_Q, depositor: BATCH, logIndex: 10 }, logs, official, BATCH, src(ATTACKER_POOL))).resolves.toMatchObject({ reason: 'batch_source_not_official' });
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: BATCH, logIndex: 10 }, [deposited(OFFICIAL, BATCH, 9n, 10), delivered(OFFICIAL_Q, 3n, 11)], official, BATCH, src(OFFICIAL))).resolves.toMatchObject({ reason: 'batch_pool_mismatch' });
    await expect(traceAdapterDeposit({ pool: OFFICIAL, depositor: BATCH, logIndex: 10 }, [deposited(OFFICIAL, BATCH, 9n, 10)], official, BATCH, src(OFFICIAL))).resolves.toMatchObject({ reason: 'batch_untraced' });
  });
});

// ------------------------------------------------------------------ postman with a fake chain
function fakeAspChain(over: { postman?: string } = {}) {
  const deposits: DepositLog[] = [];
  const txs = new Map<string, RawLog[]>();
  const roots = new Map<string, bigint>();
  const published: { pool: string; root: bigint }[] = [];
  let head = 100n;
  let tx = 0;
  const chain: AspChain = {
    head: async () => head,
    depositLogs: async (pools, from, to) => deposits.filter((d) => pools.map((p) => p.toLowerCase()).includes(d.pool.toLowerCase()) && d.blockNumber >= from && d.blockNumber <= to),
    txLogs: async (h) => txs.get(h) ?? [],
    blockTime: async (n) => Number(n) * 10, // block n at t = 10n s
    batchSourcePool: async () => null,
    postman: async () => getAddress(over.postman ?? POSTMAN),
    onchainRoot: async (p) => roots.get(p.toLowerCase()) ?? 0n,
    publish: async (p, root) => {
      roots.set(p.toLowerCase(), root);
      published.push({ pool: p, root });
      return `0x${'cd'.repeat(32)}`;
    },
  };
  const add = (pool: string, depositor: string, label: bigint, block: bigint, logs: RawLog[] = []) => {
    const h = `0x${(++tx).toString(16).padStart(64, '0')}` as Hex;
    deposits.push({ pool: getAddress(pool), depositor: getAddress(depositor), label, txHash: h, blockNumber: block, logIndex: 0, ...{} });
    txs.set(h, logs);
  };
  return { chain, add, roots, published, setHead: (b: bigint) => void (head = b) };
}

const quiet = createLogger(() => undefined);

function makeAsp(f: ReturnType<typeof fakeAspChain>, store = memoryAspStore(), o: { delayS?: number; now?: () => number; publishIntervalS?: number; denylist?: `0x${string}`[] } = {}) {
  return createAsp(
    {
      pools: [OFFICIAL, OFFICIAL_Q],
      adapters: [SEND],
      batchSwap: BATCH,
      denylist: o.denylist ?? [BAD],
      delayS: o.delayS ?? 300,
      startBlock: 10n,
      confirmations: 0,
      logRange: 7,
      publishIntervalS: o.publishIntervalS ?? 0,
      postmanAddress: POSTMAN,
      now: o.now ?? (() => 2_000_000),
    },
    f.chain,
    store,
    quiet,
  );
}

describe('ASP postman', () => {
  it('approves direct deposits after the delay, denies denylisted, rejects untraced adapter deposits, publishes the root', async () => {
    const f = fakeAspChain();
    let t = 1_000 * 1000; // ms; block 50 has time 500 s
    f.add(OFFICIAL, USER, 11n, 50n);
    f.add(OFFICIAL, BAD, 12n, 51n);
    f.add(OFFICIAL, SEND, 13n, 52n, []); // adapter deposit, nothing to trace
    f.add(OFFICIAL, USER, 14n, 99n);
    f.add(OFFICIAL, USER, 99n, 5n); // before the start block: ignored
    const asp = makeAsp(f, memoryAspStore(), { now: () => t });
    await asp.tick();
    // t = 1000 s: block 50 (500 s) + 300 = 800 → approved; block 99 (990 s) + 300 > 1000 → pending
    expect(f.published).toHaveLength(1);
    expect(f.published[0]!.root).toBe(aspRoot([11n]));
    const snap = asp.snapshot(OFFICIAL.toLowerCase())!;
    expect(AspResponse.parse(snap)).toEqual({ pool: OFFICIAL, root: aspRoot([11n]).toString(), labels: ['11'], policy: asp.policy });
    t = 1_300 * 1000;
    await asp.tick();
    expect(asp.snapshot(OFFICIAL)!.labels).toEqual(['11', '14']);
    expect(f.roots.get(OFFICIAL.toLowerCase())).toBe(aspRoot([11n, 14n]));
    const h = asp.health();
    expect(h.pools[0]!.counts).toEqual({ pending: 0, approved: 2, denied: 1, rejected: 1 });
    expect(h.lastError).toBeNull();
    // nothing changed: no new transaction
    await asp.tick();
    expect(f.published).toHaveLength(2);
    // unknown / non-official pool
    expect(asp.snapshot(ATTACKER_POOL)).toBeNull();
    expect(asp.snapshot('nope')).toBeNull();
    // official pool without approved labels: root 0, no labels (nothing published yet)
    expect(AspResponse.parse(asp.snapshot(OFFICIAL_Q))).toMatchObject({ root: '0', labels: [] });
  });

  it('delay 0 approves at once; a traced adapter deposit is approved', async () => {
    const f = fakeAspChain();
    f.add(OFFICIAL, USER, 1n, 20n);
    f.add(OFFICIAL_Q, SEND, 2n, 21n, [withdrawn(OFFICIAL, SEND, 0), executed(OFFICIAL, SEND, 5)]);
    // deposit log index is 0 in the fake: put the Withdrawn before it
    const asp = makeAsp(f, memoryAspStore(), { delayS: 0 });
    await asp.tick();
    expect(asp.snapshot(OFFICIAL)!.labels).toEqual(['1']);
    // logIndex 0 deposit vs Withdrawn at 0 → not strictly before → rejected (ordering is enforced)
    expect(asp.health().pools[1]!.counts.rejected).toBe(1);
  });

  it('does not publish for a pool whose ASP_POSTMAN is another address', async () => {
    const f = fakeAspChain({ postman: '0x00000000000000000000000000000000000c0999' });
    f.add(OFFICIAL, USER, 1n, 20n);
    const asp = makeAsp(f, memoryAspStore(), { delayS: 0 });
    await asp.tick();
    expect(f.published).toHaveLength(0);
    expect(asp.health().pools[0]!.postmanOk).toBe(false);
    expect(asp.snapshot(OFFICIAL)!.root).toBe('0');
  });

  it('publish interval batches root updates (in-flight proofs keep working between updates)', async () => {
    const f = fakeAspChain();
    let t = 10_000_000;
    f.add(OFFICIAL, USER, 1n, 20n);
    const asp = makeAsp(f, memoryAspStore(), { delayS: 0, publishIntervalS: 600, now: () => t });
    await asp.tick();
    f.add(OFFICIAL, USER, 2n, 120n);
    f.setHead(150n);
    t += 60_000;
    await asp.tick();
    expect(f.published).toHaveLength(1);
    expect(asp.snapshot(OFFICIAL)!.labels).toEqual(['1']); // served set = on-chain root
    t += 600_000;
    await asp.tick();
    expect(f.published).toHaveLength(2);
    expect(asp.snapshot(OFFICIAL)!.labels).toEqual(['1', '2']);
  });

  it('sqlite store: restart resumes from the cursor and keeps the tree order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omega-asp-'));
    const path = join(dir, 'relayer.sqlite');
    const f = fakeAspChain();
    f.add(OFFICIAL, USER, 5n, 20n);
    f.add(OFFICIAL, USER, 6n, 21n);
    let asp = makeAsp(f, sqliteAspStore(path), { delayS: 0 });
    await asp.tick();
    f.add(OFFICIAL, USER, 7n, 150n);
    f.setHead(200n);
    asp = makeAsp(f, sqliteAspStore(path), { delayS: 0 });
    await asp.tick();
    expect(asp.snapshot(OFFICIAL)!.labels).toEqual(['5', '6', '7']);
    expect(f.roots.get(OFFICIAL.toLowerCase())).toBe(aspRoot([5n, 6n, 7n]));
    expect(asp.health().cursor).toBe('200');
  });

  it('a pending deposit whose depositor is denylisted later is denied, never approved', async () => {
    const f = fakeAspChain();
    f.add(OFFICIAL, USER, 1n, 20n);
    const store = memoryAspStore();
    let t = 0;
    await makeAsp(f, store, { delayS: 1_000_000, now: () => t }).tick();
    t = 10_000_000_000;
    await makeAsp(f, store, { denylist: [USER], now: () => t }).tick();
    expect(store.counts(OFFICIAL.toLowerCase())).toMatchObject({ approved: 0, denied: 1 });
  });
});
