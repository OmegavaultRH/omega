import { describe, expect, it } from 'vitest';
import { decodeFunctionData, keccak256, toFunctionSelector, parseAbi, toHex } from 'viem';
import { HOODLOCK_ABI } from './abi/hoodlock.ts';
import { HOODLOCK_DEPLOYMENTS, type HoodLock } from './hoodlock.ts';
import {
  buildHoodLockApprovalTx,
  buildHoodLockExtendTx,
  buildHoodLockLockTx,
  buildHoodLockWithdrawTx,
  checkExtendInput,
  checkLockInput,
  checkWithdrawInput,
  decodeHoodLockCall,
  extendTerms,
  lockTerms,
  MIN_LOCK_LEAD_SECONDS,
  simulateHoodLockTx,
  withdrawTerms,
} from './hoodlockWrite.ts';
import type { ReadClient } from './read.ts';

// Synthetic addresses only.
const ME = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const TOKEN = '0x3333333333333333333333333333333333333333' as const;
const LOCKER = HOODLOCK_DEPLOYMENTS[4663]!.address;
const NOW = 1_800_000_000n;

const lock = (over: Partial<HoodLock> = {}): HoodLock => ({ id: 7n, owner: ME, token: TOKEN, amount: 10n ** 18n, unlockTime: NOW + 86_400n, withdrawn: false, ...over });

describe('HoodLock write calldata', () => {
  it('uses the selectors of the verified RobinhoodLocker source', () => {
    const src = parseAbi(['function lock(address token, uint256 amount, uint256 unlockTime) payable returns (uint256)', 'function extend(uint256 id, uint256 newUnlockTime)', 'function withdraw(uint256 id)']);
    expect(buildHoodLockLockTx(4663, { token: TOKEN, amount: 1n, unlockTime: NOW, fee: 0n }).data.slice(0, 10)).toBe(toFunctionSelector(src[0]!));
    expect(buildHoodLockExtendTx(4663, 1n, NOW).data.slice(0, 10)).toBe(toFunctionSelector(src[1]!));
    expect(buildHoodLockWithdrawTx(4663, 1n).data.slice(0, 10)).toBe(toFunctionSelector(src[2]!));
    const lockFn = HOODLOCK_ABI.find((x) => x.type === 'function' && x.name === 'lock') as { stateMutability: string };
    expect(lockFn.stateMutability).toBe('payable');
  });

  it('lock: exact args, value = fee, target = the 4663 locker', () => {
    const tx = buildHoodLockLockTx(4663, { token: TOKEN, amount: 123_456n, unlockTime: NOW + 3600n, fee: 5_000_000_000_000_000n });
    expect(tx).toMatchObject({ chainId: 4663, to: LOCKER, value: 5_000_000_000_000_000n });
    const d = decodeFunctionData({ abi: HOODLOCK_ABI, data: tx.data });
    expect(d.functionName).toBe('lock');
    expect(d.args).toEqual(['0x3333333333333333333333333333333333333333', 123_456n, NOW + 3600n]);
    expect(decodeHoodLockCall(tx.data)).toEqual({ fn: 'lock', token: TOKEN, amount: 123_456n, unlockTime: NOW + 3600n });
  });

  it('extend and withdraw send no ETH', () => {
    const e = buildHoodLockExtendTx(4663, 7n, NOW + 999n);
    const w = buildHoodLockWithdrawTx(4663, 7n);
    expect(e.value).toBe(0n);
    expect(w.value).toBe(0n);
    expect(decodeHoodLockCall(e.data)).toEqual({ fn: 'extend', id: 7n, newUnlockTime: NOW + 999n });
    expect(decodeHoodLockCall(w.data)).toEqual({ fn: 'withdraw', id: 7n });
  });

  it('refuses zero amount, zero token, unknown chains; approval is exact and to the locker', () => {
    expect(() => buildHoodLockLockTx(4663, { token: TOKEN, amount: 0n, unlockTime: NOW, fee: 0n })).toThrow();
    expect(() => buildHoodLockLockTx(4663, { token: '0x0000000000000000000000000000000000000000', amount: 1n, unlockTime: NOW, fee: 0n })).toThrow();
    expect(() => buildHoodLockWithdrawTx(1, 1n)).toThrow(/no HoodLock deployment/);
    const a = buildHoodLockApprovalTx(4663, TOKEN, 42n);
    expect(a.to).toBe(TOKEN);
    expect(a.value).toBe(0n);
    const d = decodeFunctionData({ abi: parseAbi(['function approve(address spender, uint256 amount) returns (bool)']), data: a.data });
    expect(d.args).toEqual([expect.stringMatching(new RegExp(LOCKER, 'i')), 42n]);
    expect(() => buildHoodLockApprovalTx(4663, TOKEN, (1n << 256n) - 1n)).toThrow(/unlimited/);
  });

  it('decodeHoodLockCall ignores other calldata', () => {
    expect(decodeHoodLockCall('0x095ea7b3')).toBeNull();
    expect(decodeHoodLockCall(keccak256(toHex('x')))).toBeNull();
  });
});

describe('HoodLock pre-flight checks', () => {
  it('lock', () => {
    expect(checkLockInput({ token: TOKEN, amount: 1n, unlockTime: NOW + MIN_LOCK_LEAD_SECONDS, now: NOW })).toEqual([]);
    expect(checkLockInput({ token: TOKEN, amount: 0n, unlockTime: NOW - 1n, now: NOW })).toEqual(['amount_zero', 'unlock_in_past']);
    expect(checkLockInput({ token: TOKEN, amount: 1n, unlockTime: NOW + 60n, now: NOW })).toEqual(['unlock_too_soon']);
    expect(checkLockInput({ token: TOKEN, amount: 1n, unlockTime: NOW * 1000n, now: NOW })).toEqual(['unlock_looks_like_ms']);
    expect(checkLockInput({ token: TOKEN, amount: 5n, unlockTime: NOW + 86_400n, now: NOW, tokenBalance: 4n, nativeBalance: 1n, fee: 2n })).toEqual(['insufficient_token_balance', 'insufficient_eth_for_fee']);
  });
  it('extend', () => {
    expect(checkExtendInput(lock(), ME, NOW + 86_401n)).toEqual([]);
    expect(checkExtendInput(lock(), ME, NOW + 86_400n)).toEqual(['not_later']);
    expect(checkExtendInput(lock({ owner: OTHER, withdrawn: true }), ME, NOW + 999_999n)).toEqual(['not_owner', 'already_withdrawn']);
  });
  it('withdraw', () => {
    expect(checkWithdrawInput(lock(), ME, NOW)).toEqual(['still_locked']);
    expect(checkWithdrawInput(lock(), ME, NOW + 86_400n)).toEqual([]);
    expect(checkWithdrawInput(lock({ withdrawn: true, owner: OTHER }), ME, NOW + 86_400n)).toEqual(['not_owner', 'already_withdrawn']);
  });
});

describe('HoodLock terms', () => {
  it('lock terms state irreversibility, unlock time and fee', () => {
    const t = lockTerms(4663, { token: TOKEN, amount: 9n, unlockTime: NOW + 86_400n, fee: 5n, now: NOW });
    expect(t).toMatchObject({ action: 'lock', locker: LOCKER, token: TOKEN, amount: 9n, unlockTime: NOW + 86_400n, feeWei: 5n, warnings: [] });
    const text = t.statements.join(' ');
    expect(text).toMatch(/cannot be undone/);
    expect(text).toMatch(/not HoodLock’s admin, not Omega/);
    expect(text).toContain(`unix ${NOW + 86_400n}`);
    expect(text).toContain('(5 wei)');
    expect(text).toMatch(/fee on transfer/);
    expect(lockTerms(4663, { token: TOKEN, amount: 9n, unlockTime: NOW + 11n * 365n * 86_400n, fee: 0n, now: NOW }).warnings).toHaveLength(1);
  });
  it('extend and withdraw terms carry no HoodLock fee', () => {
    const e = extendTerms(4663, lock(), NOW + 2n * 86_400n);
    expect(e).toMatchObject({ action: 'extend', feeWei: 0n, lockId: 7n, previousUnlockTime: NOW + 86_400n, unlockTime: NOW + 2n * 86_400n });
    expect(e.statements.join(' ')).toMatch(/never shorten/);
    expect(withdrawTerms(4663, lock()).feeWei).toBe(0n);
  });
});

describe('simulateHoodLockTx', () => {
  const rc = (call: () => Promise<{ data?: `0x${string}` }>): ReadClient => ({ chain: { id: 4663 } as never, provider: 'test', client: { call, getBlockNumber: async (_?: unknown) => 100n } as never });
  it('returns the lock id the contract would assign', async () => {
    const tx = buildHoodLockLockTx(4663, { token: TOKEN, amount: 1n, unlockTime: NOW + 3600n, fee: 0n });
    const r = await simulateHoodLockTx(rc(async () => ({ data: `0x${(843n).toString(16).padStart(64, '0')}` })), ME, tx);
    expect(r).toEqual({ status: 'ok', block: 100n, returnedId: 843n });
  });
  it('maps a revert reason', async () => {
    const r = await simulateHoodLockTx(rc(async () => { throw Object.assign(new Error('execution reverted: still locked'), { shortMessage: 'execution reverted: still locked' }); }), ME, buildHoodLockWithdrawTx(4663, 1n));
    expect(r).toEqual({ status: 'reverted', block: 100n, reason: 'still locked' });
  });
});
