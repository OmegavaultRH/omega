import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeEventTopics, type PublicClient } from 'viem';
import { HOODLOCK_ABI } from './abi/hoodlock.ts';
import { CHAINS, ROBINHOOD_MAINNET, checkNetwork, explorerTxUrl, explorerAddressUrl, getChain, requireChain, SUPPORT_MATRIX_VERSION } from './chains.ts';
import { decodeHoodLockLog, filterOwnedLocks, readHoodLockEvents, replayHoodLockEvents, HOODLOCK_DEPLOYMENTS, type HoodLock } from './hoodlock.ts';
import { simulateCall, wrapReadClient, SIMULATION_LIMITATIONS, finalizedCutoff } from './read.ts';
import { createChainProvider } from './provider.ts';

const A = '0x' + '11'.repeat(20);
const B = '0x' + '22'.repeat(20);
const TKN = '0x' + '33'.repeat(20);
const HASH = ('0x' + 'cd'.repeat(32)) as `0x${string}`;

describe('chain registry', () => {
  it('has the verified chains and versioned matrix', () => {
    expect(SUPPORT_MATRIX_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(CHAINS.map((c) => c.id)).toEqual([4663, 46630, 31337]);
    expect(getChain(4663)?.status).toBe('read_only');
    expect(() => requireChain(1)).toThrow(/not in the Omega support matrix/);
  });
  it('never allows writes on mainnet; testnet needs approval', () => {
    expect(checkNetwork(4663, 'write', { writeApproved: true })).toEqual({ ok: false, reason: 'read_only', chainId: 4663 });
    expect(checkNetwork(46630, 'write').ok).toBe(false);
    expect(checkNetwork(46630, 'write', { writeApproved: true }).ok).toBe(true);
    expect(checkNetwork(31337, 'write').ok).toBe(true);
    expect(checkNetwork(1, 'read')).toEqual({ ok: false, reason: 'unknown_chain', chainId: 1 });
  });
  it('explorer links validate input', () => {
    expect(explorerTxUrl(4663, HASH)).toBe(`https://robinhoodchain.blockscout.com/tx/${HASH}`);
    expect(explorerTxUrl(4663, 'javascript:alert(1)')).toBeUndefined();
    expect(explorerAddressUrl(31337, A)).toBeUndefined();
  });
  it('HoodLock address matches registry and brief', () => {
    expect(HOODLOCK_DEPLOYMENTS[4663]?.address).toBe(ROBINHOOD_MAINNET.contracts.hoodlockLocker?.address);
  });
  it('ABI copy equals reference/locker-abi.json', () => {
    const ref = JSON.parse(readFileSync(fileURLToPath(new URL('../../../reference/locker-abi.json', import.meta.url)), 'utf8'));
    expect(JSON.parse(JSON.stringify(HOODLOCK_ABI))).toEqual(ref);
  });
});

const lock = (id: bigint, owner: string, withdrawn = false): HoodLock => ({ id, owner: owner as `0x${string}`, token: TKN as `0x${string}`, amount: 100n, unlockTime: 10n, withdrawn });

describe('HoodLock stale-ownership filter', () => {
  it('drops ids transferred away, dedupes and separates withdrawn', () => {
    // A locked 0,1,2; transferred 1 to B; B transferred 1 back to A (listed twice); 2 withdrawn; 3 transferred to B
    const listed = [0n, 1n, 2n, 1n, 3n];
    const r = filterOwnedLocks(A as `0x${string}`, listed, [lock(0n, A), lock(1n, A), lock(2n, A, true), lock(3n, B)], 5n);
    expect(r.active.map((l) => l.id)).toEqual([0n, 1n]);
    expect(r.withdrawn.map((l) => l.id)).toEqual([2n]);
    expect(r.staleIds).toEqual([3n]);
    expect(r.duplicateIds).toEqual([1n]);
    expect(filterOwnedLocks(A.toUpperCase().replace('0X', '0x') as `0x${string}`, listed, [lock(0n, A)], 5n, false).withdrawn).toEqual([]);
  });
});

function lockedLog(id: bigint, owner: string, block: bigint, logIndex = 0) {
  const topics = encodeEventTopics({ abi: HOODLOCK_ABI, eventName: 'Locked', args: { id, owner: owner as `0x${string}`, token: TKN as `0x${string}` } });
  const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [500n, 1_000n]);
  return { data, topics: topics as [`0x${string}`, ...`0x${string}`[]], blockNumber: block, blockHash: HASH, transactionHash: HASH, logIndex, address: HOODLOCK_DEPLOYMENTS[4663]!.address };
}
function transferLog(id: bigint, from: string, to: string, block: bigint) {
  const topics = encodeEventTopics({ abi: HOODLOCK_ABI, eventName: 'LockOwnershipTransferred', args: { id, from: from as `0x${string}`, to: to as `0x${string}` } });
  return { data: '0x' as const, topics: topics as [`0x${string}`, ...`0x${string}`[]], blockNumber: block, blockHash: HASH, transactionHash: HASH, logIndex: 0, address: HOODLOCK_DEPLOYMENTS[4663]!.address };
}

describe('HoodLock events', () => {
  it('decodes and replays', () => {
    const e1 = decodeHoodLockLog(lockedLog(7n, A, 10n));
    const e2 = decodeHoodLockLog(transferLog(7n, A, B, 11n));
    expect(e1?.type).toBe('Locked');
    expect(e2?.type).toBe('LockOwnershipTransferred');
    const st = replayHoodLockEvents([e1!, e2!]);
    expect(st.get(7n)?.owner).toBe(B);
    expect(decodeHoodLockLog({ ...lockedLog(1n, A, 1n), topics: [HASH] })).toBeUndefined();
  });

  it('pages within the finalized cutoff and sorts', async () => {
    const calls: [bigint, bigint][] = [];
    const fake = {
      getBlock: async ({ blockTag }: { blockTag: string }) => ({ number: blockTag === 'finalized' ? 250n : 300n, timestamp: 0n }),
      getBlockNumber: async () => 300n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        calls.push([fromBlock, toBlock]);
        if (fromBlock === 100n) return [lockedLog(2n, A, 150n, 1), lockedLog(1n, A, 150n, 0)];
        if (fromBlock === 200n) return [transferLog(1n, A, B, 210n)];
        return [];
      },
    } as unknown as PublicClient;
    const rc = wrapReadClient(4663, fake, 'fake');
    const pages: number[] = [];
    const r = await readHoodLockEvents(rc, { fromBlock: 100n, toBlock: 10_000n, pageSize: 100n, onPage: (p) => pages.push(p.events) });
    expect(calls).toEqual([[100n, 199n], [200n, 250n]]);
    expect(r.cutoff).toEqual({ block: 250n, source: 'finalized_tag' });
    expect(r.complete).toBe(true);
    expect(r.scannedTo).toBe(250n);
    expect(pages).toEqual([2, 1]);
    expect(r.events.map((e) => e.meta.logIndex)).toEqual([0, 1, 0]);
    const bounded = await readHoodLockEvents(rc, { fromBlock: 100n, pageSize: 10n, maxPages: 3 });
    expect(bounded.complete).toBe(false);
    expect(bounded.scannedTo).toBe(129n);
  });

  it('falls back to depth when finalized tag is unsupported', async () => {
    const fake = { getBlock: async () => { throw new Error('unsupported'); }, getBlockNumber: async () => 5_000n } as unknown as PublicClient;
    expect(await finalizedCutoff(wrapReadClient(4663, fake), 1_000n)).toEqual({ block: 4_000n, source: 'depth_fallback' });
  });
});

describe('simulation', () => {
  const base = { getChainId: async () => 4663, getBlockNumber: async () => 99n };
  it('marks success with block, provider and limitations', async () => {
    const fake = { ...base, call: async () => ({ data: '0x01' }), estimateGas: async () => 21_000n } as unknown as PublicClient;
    const r = await simulateCall(wrapReadClient(4663, fake, 'rpc.test'), { chainId: 4663, from: A as `0x${string}`, to: B as `0x${string}` });
    expect(r.status).toBe('success');
    expect(r.blockNumber).toBe(99n);
    expect(r.provider).toBe('rpc.test');
    expect(r.assetChanges).toBeNull();
    expect(r.limitations).toBe(SIMULATION_LIMITATIONS);
    expect(r.gasEstimate).toBe(21_000n);
  });
  it('reports revert and RPC errors without fabricating', async () => {
    const reverting = { ...base, call: async () => { throw new Error('execution reverted: nope'); } } as unknown as PublicClient;
    const r = await simulateCall(wrapReadClient(4663, reverting), { chainId: 4663, from: A as `0x${string}`, to: B as `0x${string}` });
    expect(r.status).toBe('reverted');
    expect(r.returnData).toBeUndefined();
    const down = { getChainId: async () => { throw new Error('fetch failed'); } } as unknown as PublicClient;
    expect((await simulateCall(wrapReadClient(4663, down), { chainId: 4663, from: A as `0x${string}`, to: B as `0x${string}` })).status).toBe('rpc_error');
    const wrong = { ...base, getChainId: async () => 1 } as unknown as PublicClient;
    expect((await simulateCall(wrapReadClient(4663, wrong), { chainId: 4663, from: A as `0x${string}`, to: B as `0x${string}` })).status).toBe('wrong_chain');
  });
});

describe('provider facade', () => {
  it('mainnet provider refuses writes and has no signers by default', async () => {
    const p = createChainProvider({ read: wrapReadClient(4663, {} as PublicClient) });
    const caps = p.capabilities();
    expect(caps.writesAllowed).toBe(false);
    expect(caps.externalSigning).toBe(false);
    await expect(p.signVault({ payload: new Uint8Array(), digest: new Uint8Array(32), summary: '' })).rejects.toThrow(/no vault signer/);
    await expect(p.connect()).rejects.toThrow();
  });
});

describe('Base is read-only in Omega (multichain Milestone A)', () => {
  it('is readable but never in the support matrix, so writes and wallet switches are refused', async () => {
    const { getReadableChain, getChain, checkNetwork, BASE_MAINNET } = await import('./chains.ts');
    expect(getReadableChain(8453)).toBe(BASE_MAINNET);
    expect(getChain(8453)).toBeUndefined();
    expect(checkNetwork(8453, 'write', { writeApproved: true })).toEqual({ ok: false, reason: 'unknown_chain', chainId: 8453 });
    expect(BASE_MAINNET.rpcUrls).toEqual(['https://mainnet.base.org']);
  });
});
