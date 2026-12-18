/**
 * G-R1: an independent witness provider. A single lying provider must not be
 * able to write a false view: hidden or injected logs, a forked header, or a finalized tag the witness has not
 * reached yet. Each case models the primary lying and the witness honest (and once the reverse).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Abi, Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb, type Db } from './db.ts';
import { runIndexer, IndexerError, type SourceConfig } from './indexer.ts';
import { FakeChain } from './testing/fakeChain.ts';
import type { IndexerRpc } from './rpc.ts';
import { queryEvents } from './store.ts';

const LOCKER = '0x00000000000000000000000000000000000000aa' as Hex;
const TOKEN = '0x00000000000000000000000000000000000000f1' as Hex;
const ALICE = '0x000000000000000000000000000000000000a11c' as Hex;
const abi = HOODLOCK_ABI as unknown as Abi;
const src: SourceConfig = { id: 'hl', chainId: 31337, address: LOCKER, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n, external: true };
const locked = (id: bigint) => ({ address: LOCKER, abi, eventName: 'Locked', args: { id, owner: ALICE, token: TOKEN, amount: 100n, unlockTime: 2_000_000_000n } });

function wrap(inner: IndexerRpc, over: Partial<IndexerRpc>): IndexerRpc {
  return { chainId: over.chainId ?? (() => inner.chainId()), getBlock: over.getBlock ?? ((t) => inner.getBlock(t)), getLogs: over.getLogs ?? ((q) => inner.getLogs(q)) };
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof IndexerError ? e.code : `other:${(e as Error).message}`;
  }
  return 'ok';
};

let db: Db;
let chain: FakeChain;
beforeEach(() => {
  db = openDb(':memory:');
  chain = new FakeChain();
  chain.mine(2);
  chain.mineWithLogs([locked(1n)]);
  chain.mine(2);
  chain.mineWithLogs([locked(2n)]);
  chain.mine(4);
});

describe('G-R1 witness provider', () => {
  it('indexes normally when both providers agree, and records that logs were witnessed', async () => {
    const r = await runIndexer({ db, rpc: chain, witness: wrap(chain, {}), chainId: 31337, sources: [src], pageSize: 3n });
    expect(r.complete).toBe(true);
    expect(r.witness).toBe('headers_and_logs');
    expect(queryEvents(db, { chainId: 31337 }).length).toBe(2);
  });

  it('records "none" without a witness (default behaviour unchanged)', async () => {
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(r.witness).toBe('none');
  });

  it('stops when the primary hides a log the witness has, and stores nothing from that page', async () => {
    const lying = wrap(chain, { getLogs: async (q) => (await chain.getLogs(q)).filter((l) => l.blockNumber !== 6n) });
    expect(await code(runIndexer({ db, rpc: lying, witness: chain, chainId: 31337, sources: [src], pageSize: 100n }))).toBe('witness_mismatch');
    expect(queryEvents(db, { chainId: 31337 }).length).toBe(0);
  });

  it('stops when the primary alters log data (same position, different amount)', async () => {
    const lying = wrap(chain, {
      getLogs: async (q) => (await chain.getLogs(q)).map((l) => (l.blockNumber === 3n ? { ...l, data: (l.data.slice(0, -1) + (l.data.endsWith('0') ? '1' : '0')) as Hex } : l)),
    });
    expect(await code(runIndexer({ db, rpc: lying, witness: chain, chainId: 31337, sources: [src] }))).toBe('witness_mismatch');
  });

  it('stops when a lying witness injects a log the primary does not have (either side lying stalls, neither writes)', async () => {
    const extra = new FakeChain();
    extra.mine(2);
    extra.mineWithLogs([locked(9n)]);
    const lyingWitness = wrap(chain, { getLogs: async (q) => [...(await chain.getLogs(q)), ...(await extra.getLogs(q))] });
    expect(await code(runIndexer({ db, rpc: chain, witness: lyingWitness, chainId: 31337, sources: [src] }))).toBe('witness_mismatch');
    expect(queryEvents(db, { chainId: 31337 }).length).toBe(0);
  });

  it('stops when the providers disagree on a header hash (forked view)', async () => {
    // Witness sees a different block from 5 on (as if the primary served a private fork).
    const fork = wrap(chain, {
      getBlock: async (t) => {
        const b = await chain.getBlock(t);
        return b && b.number >= 5n ? { ...b, hash: ('0x' + 'ee'.repeat(32)) as Hex } : b;
      },
    });
    expect(await code(runIndexer({ db, rpc: chain, witness: fork, chainId: 31337, sources: [src], witnessLogs: false }))).toBe('witness_mismatch');
  });

  it('caps the cutoff to the witness finalized head when the primary claims more is final', async () => {
    const w = wrap(chain, { getBlock: async (t) => (t === 'finalized' ? chain.getBlock(4n) : chain.getBlock(t)) });
    const r = await runIndexer({ db, rpc: chain, witness: w, chainId: 31337, sources: [src] });
    expect(r.head).toBe(4n);
    expect(queryEvents(db, { chainId: 31337 }).length).toBe(1);
  });

  it('refuses a witness on a different chain', async () => {
    const other = new FakeChain(46630);
    expect(await code(runIndexer({ db, rpc: chain, witness: other, chainId: 31337, sources: [src] }))).toBe('witness_mismatch');
  });

  it('fails closed (witness_unavailable) when the witness does not answer the finalized tag', async () => {
    const err = Object.assign(new Error('invalid block tag'), { code: -32602 });
    const w = wrap(chain, { getBlock: async (t) => { if (t === 'finalized') throw err; return chain.getBlock(t); } });
    expect(await code(runIndexer({ db, rpc: chain, witness: w, chainId: 31337, sources: [src] }))).toBe('witness_unavailable');
  });

  it('with witnessLogs=false only headers are compared (hidden logs are then not caught, by design)', async () => {
    const lying = wrap(chain, { getLogs: async (q) => (await chain.getLogs(q)).filter((l) => l.blockNumber !== 6n) });
    const r = await runIndexer({ db, rpc: lying, witness: chain, witnessLogs: false, chainId: 31337, sources: [src] });
    expect(r.witness).toBe('headers');
    expect(queryEvents(db, { chainId: 31337 }).length).toBe(1);
  });
});
