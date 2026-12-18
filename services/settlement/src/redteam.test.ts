/**
 * Red-team tests for eligibility reconstruction and the Merkle tree.
 * Each test fails if the hypothesised weakness exists.
 */
import { describe, it, expect } from 'vitest';
import type { Hex } from 'viem';
import { computeEligibility, epochStart, epochEnd, DEFAULT_EPOCH_ORIGIN, DEFAULT_EPOCH_LENGTH, type LockEvent, type EligibilityPolicy } from './eligibility.ts';
import { allocate } from './allocation.ts';
import { buildTree, getProof, verifyProof, leafHash, hashPair } from './merkle.ts';

const OMEGA = '0x00000000000000000000000000000000000000e0' as Hex;
const A = '0x000000000000000000000000000000000000000A' as Hex; // mixed case on purpose
const B = '0x000000000000000000000000000000000000000b' as Hex;
const DIST = '0x00000000000000000000000000000000000000d1' as Hex;
const USDC = '0x00000000000000000000000000000000000000d0' as Hex;
const WETH = '0x00000000000000000000000000000000000000d2' as Hex;
const DAY = 86_400n;

const policy: EligibilityPolicy = { epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH, omegaToken: OMEGA };
const E = 2900n;
const S = epochStart(policy, E);
const END = epochEnd(policy, E);

let bn = 1_000n;
const ev = (name: string, t: bigint, args: Record<string, unknown>, logIndex = 0): LockEvent => ({ name, blockNumber: bn++, logIndex, timestamp: t, txHash: `0x${bn.toString(16).padStart(64, '0')}`, args });
const lock = (id: number, owner: Hex, amount: bigint, t: bigint, unlockTime: bigint) => ev('Locked', t, { id: String(id), owner, token: OMEGA, amount: String(amount), unlockTime: String(unlockTime) });
const w = (r: ReturnType<typeof computeEligibility>, a: Hex) => r.weights.get(a.toLowerCase()) ?? 0n;

describe('red team: eligibility reconstruction', () => {
  it('RT-50 transfer A→B→A→B inside one epoch: weight follows the owner at each instant, total conserved', () => {
    const events = [
      lock(1, A, 10n, S - DAY, END + DAY),
      ev('LockOwnershipTransferred', S + DAY, { id: '1', from: A, to: B }),
      ev('LockOwnershipTransferred', S + 2n * DAY, { id: '1', from: B, to: A }),
      ev('LockOwnershipTransferred', S + 4n * DAY, { id: '1', from: A, to: B }),
    ];
    const r = computeEligibility(events, policy, E);
    expect(w(r, A)).toBe(10n * 3n * DAY); // [S, S+1d) + [S+2d, S+4d)
    expect(w(r, B)).toBe(10n * 4n * DAY); // [S+1d, S+2d) + [S+4d, END)
    expect(r.totalWeight).toBe(10n * 7n * DAY); // never double-counted (the locksByOwner quirk has no effect here)
  });

  it('RT-51 extend during the epoch (before expiry) changes nothing; extend after expiry is prospective only', () => {
    const base = computeEligibility([lock(1, A, 1n, S, END + DAY)], policy, E);
    const ext = computeEligibility([lock(1, A, 1n, S, END + DAY), ev('Extended', S + DAY, { id: '1', newUnlockTime: String(END + 99n * DAY) })], policy, E);
    expect(ext.totalWeight).toBe(base.totalWeight);
    // expired at S+1d, extended at S+3d → gap [S+1d, S+3d) is NOT credited retroactively
    const gap = computeEligibility([lock(1, A, 1n, S, S + DAY), ev('Extended', S + 3n * DAY, { id: '1', newUnlockTime: String(END + DAY) })], policy, E);
    expect(w(gap, A)).toBe(DAY + 4n * DAY);
  });

  it('RT-52 withdraw at exactly unlockTime: weight ends at unlockTime, no extra second', () => {
    const u = S + 2n * DAY;
    const r = computeEligibility([lock(1, A, 7n, S, u), ev('Withdrawn', u, { id: '1', owner: A, amount: '7' })], policy, E);
    expect(w(r, A)).toBe(7n * 2n * DAY);
    // transfer of the withdrawn lock (HoodLock allows it) never revives it
    const t = computeEligibility([lock(1, A, 7n, S, u), ev('Withdrawn', u, { id: '1', owner: A, amount: '7' }), ev('LockOwnershipTransferred', u + 1n, { id: '1', from: A, to: B })], policy, E);
    expect(w(t, B)).toBe(0n);
  });

  it('RT-53 boundary events: an event at exactly epochEnd belongs to the next epoch; a lock at epochStart counts in full', () => {
    const r = computeEligibility([lock(1, A, 1n, S, END + DAY), ev('Withdrawn', END, { id: '1', owner: A, amount: '1' }), lock(2, B, 1n, END, END + 9n * DAY)], policy, E);
    expect(w(r, A)).toBe(END - S);
    expect(w(r, B)).toBe(0n);
    expect(r.eventsConsumed).toBe(1);
  });

  it('RT-54 a re-delivered duplicate event (same block/log) does not change weights; address case does not split accounts', () => {
    const l = lock(1, A, 5n, S, END + DAY);
    const t = ev('LockOwnershipTransferred', S + DAY, { id: '1', from: A, to: B.toUpperCase().replace('0X', '0x') });
    const once = computeEligibility([l, t], policy, E);
    const twice = computeEligibility([l, t, { ...t }, { ...l }].sort((x, y) => Number(x.blockNumber - y.blockNumber)), policy, E);
    expect(canon(twice.weights)).toBe(canon(once.weights));
    expect(once.weights.size).toBe(2);
  });

  it('RT-55 orphan events (indexing gap) are counted so the snapshot refuses to publish', () => {
    const r = computeEligibility([ev('LockOwnershipTransferred', S + DAY, { id: '77', from: A, to: B })], policy, E);
    expect(r.orphanEvents).toBe(1);
  });
});

describe('red team: allocation and Merkle', () => {
  it('RT-56 allocation never exceeds funding, for adversarial weights', () => {
    const funding = 1_000_003n;
    const weights = new Map<string, bigint>();
    for (let i = 1; i <= 50; i++) weights.set(`0x${i.toString(16).padStart(40, '0')}`, BigInt(i) ** 7n + 1n);
    weights.set('0x' + 'f'.repeat(40), 1n); // dust-sized account
    const a = allocate(USDC, funding, weights);
    const sum = a.shares.reduce((s, x) => s + x.amount, 0n);
    expect(sum + a.dust).toBe(funding);
    expect(a.dust).toBeLessThan(BigInt(weights.size));
    expect(sum).toBeLessThanOrEqual(funding);
  });

  it('RT-57 leaves bind chain/distributor/epoch/asset; an internal node never equals a leaf of the same tree', () => {
    const base = { chainId: 4663n, distributor: DIST, epoch: E, account: A, asset: USDC, amount: 100n };
    const variants = [
      leafHash(base),
      leafHash({ ...base, chainId: 46630n }),
      leafHash({ ...base, distributor: B }),
      leafHash({ ...base, epoch: E + 1n }),
      leafHash({ ...base, asset: WETH }),
      leafHash({ ...base, amount: 101n }),
    ];
    expect(new Set(variants).size).toBe(variants.length);
    const tree = buildTree(variants);
    const internal = new Set(tree.layers.slice(1).flat());
    for (const l of variants) expect(internal.has(l)).toBe(false);
    for (const l of variants) expect(verifyProof(getProof(tree, l), tree.root, l)).toBe(true);
    // a proof for one leaf never verifies another leaf
    expect(verifyProof(getProof(tree, variants[0]!), tree.root, variants[1]!)).toBe(false);
    // the root of a two-leaf subtree is not accepted as a leaf with an empty proof against the full root
    expect(verifyProof([], tree.root, hashPair(tree.layers[0]![0]!, tree.layers[0]![1]!))).toBe(false);
    expect(() => buildTree([variants[0]!, variants[0]!])).toThrow(/duplicate/);
  });
});

function canon(m: Map<string, bigint>): string {
  return JSON.stringify([...m.entries()].sort().map(([k, v]) => [k, v.toString()]));
}
