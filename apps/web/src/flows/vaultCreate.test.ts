import { describe, expect, it } from 'vitest';
import type { ReadClient } from '@omega/chain';
import { resolveVaultCreation } from './vault.ts';

const FACTORY = '0x7f9886a33174c28678ada1aac27cb648c80aa331' as const;
const PREDICTED = '0x00000000000000000000000000000000000a11ce' as const;
const DEV = `0x${'11'.repeat(32)}` as const;
const REC = `0x${'22'.repeat(32)}` as const;

/** Read client stub: answers isVault / recoveryKeyHash / isDeviceActive from a fixed chain state. */
function rc(state: { isVault: boolean; recoveryKeyHash?: string; active?: boolean }): ReadClient {
  const client = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'isVault') return state.isVault;
      if (functionName === 'recoveryKeyHash') return state.recoveryKeyHash ?? REC;
      if (functionName === 'isDeviceActive') return state.active ?? true;
      throw new Error(`unexpected ${functionName}`);
    },
  };
  return { client } as unknown as ReadClient;
}

describe('vault creation outcome (RT3-L-06: a copied createVault sent first)', () => {
  const base = { factory: FACTORY, predicted: PREDICTED, deviceKeyHash: DEV, recoveryKeyHash: REC } as const;
  it('a reverted create still counts when the factory lists the vault with these keys', async () => {
    expect(await resolveVaultCreation(rc({ isVault: true }), { ...base, createJobState: 'failed' })).toBe('created_by_someone_else');
  });
  it('the normal case: created by the user’s own transaction', async () => {
    expect(await resolveVaultCreation(rc({ isVault: true }), { ...base, createJobState: 'finalized' })).toBe('created');
    expect(await resolveVaultCreation(rc({ isVault: true }), base)).toBe('created');
  });
  it('no vault, or a vault with other keys, is not created', async () => {
    expect(await resolveVaultCreation(rc({ isVault: false }), { ...base, createJobState: 'failed' })).toBe('not_created');
    expect(await resolveVaultCreation(rc({ isVault: true, recoveryKeyHash: `0x${'33'.repeat(32)}` }), { ...base, createJobState: 'failed' })).toBe('not_created');
    expect(await resolveVaultCreation(rc({ isVault: true, active: false }), { ...base, createJobState: 'failed' })).toBe('not_created');
  });
});
