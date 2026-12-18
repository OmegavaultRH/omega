import { describe, expect, it } from 'vitest';
import { decodeFunctionData, keccak256, parseAbi } from 'viem';
import { HOODLOCK_ABI, HOODLOCK_DEPLOYMENTS, type HoodLock, type LockPlanReads } from '@omega/chain';
import { materialDigest } from '@omega/domain';
import { batchEligible, buildExtendPlan, buildLockPlan, buildWithdrawPlan, hoodLockBatchRequest, parseUnlockInput, toUnlockInput, unlockRule, DEFAULT_LOCK_DAYS, HOODLOCK_REVIEW_TTL_MS } from './hoodlock.ts';
import { evaluateWrite } from './writeGate.ts';
import { kindFor } from './handoff.ts';
import { buildHoodLockWithdrawTx } from '@omega/chain';
import { createJobStore } from '../jobs/jobStore.ts';
import { authorizeAndSubmit, openReview, type WalletPort } from './execute.ts';
import type { KV } from '../lib/persist.ts';

// Synthetic addresses only.
const ME = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const WETH = { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const, symbol: 'WETH', decimals: 18, verified: true };
const LOCKER = HOODLOCK_DEPLOYMENTS[4663]!.address;
const T = 1_800_000_000n;
const NOW = Number(T) * 1000;
const FEE = 5_000_000_000_000_000n;
const reads = (over: Partial<LockPlanReads> = {}): LockPlanReads => ({ block: 100n, blockTimestamp: T, fee: FEE, allowance: 0n, tokenBalance: 10n ** 18n, nativeBalance: 10n ** 18n, provider: 'test', ...over });
const at = { block: 100n, blockTimestamp: T, provider: 'test' };
const lock = (over: Partial<HoodLock> = {}): HoodLock => ({ id: 9n, owner: ME, token: WETH.address, amount: 10n ** 16n, unlockTime: T + 3600n, withdrawn: false, ...over });

describe('HoodLock lock plan', () => {
  it('Omega fee: none yet before deployment; an exact fee transfer step before the lock once live; not charged twice', () => {
    const before = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads(), { status: 'skipped', reason: '' }, NOW);
    expect(before.steps.map((s) => s.id)).toEqual(['approve', 'lock']);
    expect(before.omegaFeeText).toBe("None yet. 0.10% once Omega's fee contracts are live.");
    const SINK = '0x00000000000000000000000000000000000fee02' as const; // synthetic
    const live = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads(), { status: 'skipped', reason: '' }, NOW, { deployed: true, bps: 10, sink: SINK });
    expect(live.steps.map((s) => s.id)).toEqual(['approve', 'omega_fee', 'lock']);
    expect(live.omegaFee).toEqual({ fee: 10n ** 13n, bps: 10, sink: SINK });
    const f = live.steps[1]!;
    expect(f.tx.to).toBe(WETH.address.toLowerCase());
    expect(f.checks.every((c) => c.ok)).toBe(true);
    expect(live.consistent).toBe(true);
    const short = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ tokenBalance: 10n ** 16n }), { status: 'skipped', reason: '' }, NOW, { deployed: true, bps: 10, sink: SINK });
    expect(short.consistent).toBe(false);
    const again = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ allowance: 10n ** 16n }), { status: 'ok', block: 100n }, NOW, { deployed: true, bps: 10, sink: SINK, alreadyPaid: true });
    expect(again.steps.map((s) => s.id)).toEqual(['lock']);
    expect(again.omegaFeeText).toMatch(/already paid/);
    const zero = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads(), { status: 'skipped', reason: '' }, NOW, { deployed: true, bps: 0, sink: SINK });
    expect(zero.omegaFeeText).toBe('None (0.00%)');
    expect(zero.steps.map((s) => s.id)).toEqual(['approve', 'lock']);
  });

  it('needs an exact approval first, then a lock that pays exactly the fee', () => {
    const p = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads(), { status: 'skipped', reason: 'after approval' }, NOW);
    expect(p.steps.map((s) => s.id)).toEqual(['approve', 'lock']);
    expect(p.consistent).toBe(true);
    const [ap, lk] = p.steps;
    expect(ap!.tx.to).toBe(WETH.address);
    expect(decodeFunctionData({ abi: parseAbi(['function approve(address,uint256) returns (bool)']), data: ap!.tx.data }).args).toEqual([expect.stringMatching(new RegExp(LOCKER, 'i')), 10n ** 16n]);
    expect(ap!.material.recipient).toBe(LOCKER);
    expect(ap!.analysis.findings.some((f) => f.category === 'unlimited_approval')).toBe(false);
    expect(lk!.tx).toMatchObject({ chainId: 4663, to: LOCKER, value: FEE });
    expect(decodeFunctionData({ abi: HOODLOCK_ABI, data: lk!.tx.data }).args).toEqual([expect.stringMatching(/0x0bd7d308f8e1639fab988df18a8011f41eacad73/i), 10n ** 16n, T + 86_400n]);
    expect(lk!.material).toMatchObject({ chainId: 4663, from: ME, to: LOCKER, amountRaw: String(10n ** 16n), valueRaw: String(FEE), calldataHash: keccak256(lk!.tx.data) });
    expect(lk!.jobKind).toBe('hoodlock_lock');
    expect(lk!.analysis.findings.map((f) => f.category)).toContain('time_lock');
    expect(p.terms.feeWei).toBe(FEE);
    expect(p.expiresAt - p.createdAt).toBe(HOODLOCK_REVIEW_TTL_MS);
  });

  it('skips the approval when the allowance already covers the amount', () => {
    const p = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ allowance: 10n ** 16n }), { status: 'ok', block: 100n, returnedId: 843n }, NOW);
    expect(p.steps.map((s) => s.id)).toEqual(['lock']);
  });

  it('is inconsistent on pre-flight problems or a reverting simulation', () => {
    expect(buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 60n, reads(), { status: 'skipped', reason: '' }, NOW)).toMatchObject({ consistent: false, problems: ['unlock_too_soon'] });
    expect(buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ nativeBalance: 1n }), { status: 'skipped', reason: '' }, NOW).problems).toEqual(['insufficient_eth_for_fee']);
    expect(buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ allowance: 10n ** 16n }), { status: 'reverted', block: 100n, reason: 'fee too low' }, NOW).consistent).toBe(false);
  });
});

describe('HoodLock one-click batch (EIP-5792)', () => {
  it('offers approve → fee → lock as one atomic request only when every check passes', () => {
    const SINK = '0x00000000000000000000000000000000000fee02' as const; // synthetic
    const live = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads(), { status: 'skipped', reason: '' }, NOW, { deployed: true, bps: 10, sink: SINK });
    expect(batchEligible(live)).toBe(true);
    const r = hoodLockBatchRequest(live, ME);
    expect(r.method).toBe('wallet_sendCalls');
    expect(r.params[0]!.atomicRequired).toBe(true);
    expect(r.params[0]!.calls.map((c) => c.to.toLowerCase())).toEqual([WETH.address, WETH.address, LOCKER.toLowerCase()]);
    expect(r.params[0]!.calls[2]!.value).toBe(`0x${FEE.toString(16)}`);
    const short = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ tokenBalance: 10n ** 16n }), { status: 'skipped', reason: '' }, NOW, { deployed: true, bps: 10, sink: SINK });
    expect(batchEligible(short)).toBe(false);
    const single = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ allowance: 10n ** 16n }), { status: 'ok', block: 100n }, NOW);
    expect(batchEligible(single)).toBe(false);
    const reverted = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads(), { status: 'reverted', block: 100n, reason: 'x' }, NOW, { deployed: true, bps: 10, sink: SINK });
    expect(batchEligible(reverted)).toBe(false);
  });
});

describe('HoodLock extend / withdraw plans', () => {
  it('extend: owner only, strictly later, no ETH', () => {
    const p = buildExtendPlan(4663, ME, lock(), WETH, T + 7200n, at, { status: 'ok', block: 100n }, NOW);
    expect(p.consistent).toBe(true);
    expect(p.steps[0]!.tx.value).toBe(0n);
    expect(p.steps[0]!.jobKind).toBe('hoodlock_extend');
    expect(buildExtendPlan(4663, ME, lock(), WETH, T + 3600n, at, { status: 'ok', block: 100n }, NOW).consistent).toBe(false);
    expect(buildExtendPlan(4663, ME, lock({ owner: OTHER }), WETH, T + 7200n, at, { status: 'ok', block: 100n }, NOW).problems).toContain('not_owner');
  });
  it('withdraw: only after unlock', () => {
    expect(buildWithdrawPlan(4663, ME, lock(), WETH, at, { status: 'reverted', block: 100n, reason: 'still locked' }, NOW)).toMatchObject({ consistent: false, problems: ['still_locked'] });
    const ok = buildWithdrawPlan(4663, ME, lock({ unlockTime: T - 1n }), WETH, at, { status: 'ok', block: 100n }, NOW);
    expect(ok.consistent).toBe(true);
    expect(ok.steps[0]!.material.recipient).toBe(ME);
  });
});

describe('HoodLock write gate and job lifecycle', () => {
  it('is a live, user-signed mainnet transaction that needs the acknowledgement', () => {
    const c = { kind: 'hoodlock' as const, environment: 'mainnet' as const, txChainId: 4663, wallet: { connected: true, chainId: 4663 } };
    expect(evaluateWrite(c)).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite({ ...c, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite({ ...c, liveAck: true, environment: 'testnet' })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(evaluateWrite({ ...c, liveAck: true, txChainId: 46630, wallet: { connected: true, chainId: 46630 } })).toMatchObject({ allowed: false, block: 'not_deployed' });
  });

  it('the wallet receives exactly the reviewed lock transaction', async () => {
    const m = new Map<string, string>();
    const kv: KV = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
    const jobs = createJobStore(kv, () => NOW);
    const p = buildLockPlan(4663, ME, WETH, 10n ** 16n, T + 86_400n, reads({ allowance: 10n ** 16n }), { status: 'ok', block: 100n }, NOW);
    const st = p.steps[0]!;
    const rec = openReview(jobs, { kind: st.jobKind, material: st.material, meta: { title: st.title, route: '/rewards' }, quote: { quoteId: 'hoodlock:100', expiresAt: p.expiresAt, providerId: 'hoodlock' }, simulatedAtBlock: 100n }, NOW);
    const sent: unknown[] = [];
    const wallet: WalletPort = { binding: () => ({ epoch: 1, chainId: 4663, account: ME }), send: async (_b, tx) => (sent.push(tx), `0x${'a'.repeat(64)}`) };
    expect(await authorizeAndSubmit(jobs, rec.job.id, st.material, st.tx, wallet, () => NOW + 1)).toMatchObject({ status: 'submitted' });
    expect(sent).toEqual([{ to: LOCKER, data: st.tx.data, value: FEE }]);
    expect(materialDigest(jobs.get(rec.job.id)!.job.material)).toBe(materialDigest(st.material));
  });
});

describe('extension handoff labels', () => {
  it('labels HoodLock calls only at the locker address', () => {
    const w = buildHoodLockWithdrawTx(4663, 1n);
    expect(kindFor(w.data, w.to)).toBe('hoodlock_withdraw');
    expect(kindFor(w.data, OTHER)).not.toBe('hoodlock_withdraw');
    const p = buildLockPlan(4663, ME, WETH, 1n, T + 86_400n, reads({ allowance: 1n }), { status: 'ok', block: 1n }, NOW);
    expect(kindFor(p.steps[0]!.tx.data, LOCKER)).toBe('hoodlock_lock');
  });
});

describe('unlock input', () => {
  it('round-trips minute precision and rejects junk', () => {
    const s = parseUnlockInput('2030-01-02T03:04');
    expect(s).not.toBeNull();
    expect(toUnlockInput(s!)).toBe('2030-01-02T03:04');
    expect(parseUnlockInput('soon')).toBeNull();
  });

  it('the 10-minute rule shows only when broken; the default (30 days) is valid', () => {
    const now = Date.UTC(2026, 11, 16, 12, 0, 0);
    const s = BigInt(now / 1000);
    expect(unlockRule(s + BigInt(DEFAULT_LOCK_DAYS) * 86_400n, now)).toBeNull();
    expect(unlockRule(s + 600n, now)).toBeNull();
    expect(unlockRule(s + 599n, now)).toBe('Pick a time at least 10 minutes from now.');
    expect(unlockRule(s - 60n, now)).toBe('Pick a time at least 10 minutes from now.');
    expect(unlockRule(null, now)).toBe('Enter a date and time.');
  });
});
