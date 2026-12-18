import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { buildHoodLockLockTx, buildHoodLockWithdrawTx, HOODLOCK_DEPLOYMENTS } from '@omega/chain';
import { InternalRequests } from '../shared/messages.ts';

// Synthetic addresses only.
const ME = '0x1111111111111111111111111111111111111111' as const;
const TOKEN = '0x3333333333333333333333333333333333333333' as const;
const LOCKER = HOODLOCK_DEPLOYMENTS[4663]!.address;

const payload = (kind: string, tx: { to: string; data: `0x${string}`; value: bigint }) => ({
  kind,
  idempotencyKey: 'hl_0123456789abcdef0123',
  material: { chainId: 4663, from: ME, to: tx.to, assetId: `4663:${TOKEN}`, amountRaw: '1', valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data) },
  tx: { to: tx.to, data: tx.data, value: tx.value.toString(), chainId: 4663 },
  quote: { quoteId: 'hoodlock:1', expiresAt: 1, providerId: 'hoodlock' },
  summary: 'Lock',
  display: { unlock: 'x', irreversible: 'y' },
});

describe('extension jobs.create accepts HoodLock jobs', () => {
  it('lock / withdraw kinds pass the message schema; unknown kinds do not', () => {
    const lock = buildHoodLockLockTx(4663, { token: TOKEN, amount: 1n, unlockTime: 2_000_000_000n, fee: 5n });
    expect(lock.to).toBe(LOCKER);
    expect(InternalRequests['jobs.create'].safeParse(payload('hoodlock_lock', lock)).success).toBe(true);
    expect(InternalRequests['jobs.create'].safeParse(payload('hoodlock_withdraw', buildHoodLockWithdrawTx(4663, 1n))).success).toBe(true);
    expect(InternalRequests['jobs.create'].safeParse(payload('hoodlock_transfer', lock)).success).toBe(false);
  });
});
