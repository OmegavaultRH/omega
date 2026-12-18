/** HoodLock calls are decoded with the locker's own ABI, but only at a known locker address. */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData } from 'viem';
import { buildHoodLockExtendTx, buildHoodLockLockTx, buildHoodLockWithdrawTx, HOODLOCK_ABI, HOODLOCK_DEPLOYMENTS } from '@omega/chain';
import { decodeCalldata } from './decode.ts';
import { analyzeTransaction } from './analyze.ts';

const USER = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const TOKEN = '0x3333333333333333333333333333333333333333' as const;
const LOCKER = HOODLOCK_DEPLOYMENTS[4663]!.address;
const NOW_MS = 1_800_000_000_000;
const NOW = BigInt(NOW_MS / 1000);
const ctx = { chainId: 4663, now: NOW_MS, contractInfo: (a: `0x${string}`) => (a === LOCKER ? { verification: 'verified' as const, name: 'HoodLock locker' } : undefined) };

describe('HoodLock decoding and findings', () => {
  it('decodes lock / extend / withdraw at the locker', () => {
    const l = buildHoodLockLockTx(4663, { token: TOKEN, amount: 5n, unlockTime: NOW + 3600n, fee: 7n });
    expect(decodeCalldata(l.to, l.data, l.value)).toMatchObject({ kind: 'locker', functionName: 'lock', token: TOKEN, amount: 5n, unlockTime: NOW + 3600n });
    const e = buildHoodLockExtendTx(4663, 3n, NOW + 9n);
    expect(decodeCalldata(e.to, e.data)).toMatchObject({ kind: 'locker', functionName: 'extend', lockId: 3n, unlockTime: NOW + 9n });
    const w = buildHoodLockWithdrawTx(4663, 3n);
    expect(decodeCalldata(w.to, w.data)).toMatchObject({ kind: 'locker', functionName: 'withdraw', lockId: 3n });
  });

  it('does not treat withdraw(uint256) elsewhere (e.g. WETH unwrap) as a HoodLock call', () => {
    const w = buildHoodLockWithdrawTx(4663, 3n);
    expect(decodeCalldata(OTHER, w.data).kind).not.toBe('locker');
  });

  it('lock is flagged as an irreversible time lock and reports the fee as native value', () => {
    const l = buildHoodLockLockTx(4663, { token: TOKEN, amount: 5n, unlockTime: NOW + 3600n, fee: 5_000_000_000_000_000n });
    const r = analyzeTransaction({ from: USER, ...l }, { ...ctx, intent: { kind: 'lock', token: TOKEN, amount: 5n } });
    expect(r.verdict).toBe('review');
    expect(r.findings.map((f) => f.category)).toEqual(expect.arrayContaining(['time_lock', 'native_value']));
    expect(r.findings.find((f) => f.category === 'time_lock')!.explanation).toMatch(/cannot be undone/);
    expect(r.findings.some((f) => f.severity === 'high')).toBe(false);
  });

  it('mismatched amount, past unlock time and value on extend are flagged', () => {
    const l = buildHoodLockLockTx(4663, { token: TOKEN, amount: 6n, unlockTime: NOW - 1n, fee: 0n });
    const r = analyzeTransaction({ from: USER, ...l }, { ...ctx, intent: { kind: 'lock', token: TOKEN, amount: 5n } });
    expect(r.verdict).toBe('high_risk');
    expect(r.findings.map((f) => f.title)).toEqual(expect.arrayContaining(['Amount is not the one you entered', 'Unlock time is already in the past']));
    const e = buildHoodLockExtendTx(4663, 1n, NOW + 9n);
    expect(analyzeTransaction({ from: USER, ...e, value: 1n }, ctx).verdict).toBe('high_risk');
  });

  it('withdraw is informational; handing a lock to someone else is high risk', () => {
    const w = buildHoodLockWithdrawTx(4663, 1n);
    expect(analyzeTransaction({ from: USER, ...w }, ctx).verdict).toBe('no_known_risk');
    const data = encodeFunctionData({ abi: HOODLOCK_ABI, functionName: 'transferLockOwnership', args: [1n, OTHER] });
    const t = analyzeTransaction({ from: USER, to: LOCKER, data }, ctx);
    expect(t.verdict).toBe('high_risk');
  });
});
