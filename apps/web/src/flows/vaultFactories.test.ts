import { describe, expect, it } from 'vitest';
import { allowsNoDelay, vaultFactoriesFor, vaultFactoryFor } from './vault.ts';
import { deviceLogStart, readRecoveryState } from './vaultActions.ts';

const V1 = '0x7f9886a33174c28678ada1aac27cb648c80aa331';

describe('vault factories (PR #57: a second factory for recovery delay None)', () => {
  it('4663: new vaults use vaultFactoryV2 (None allowed); first-factory vaults are still recognised', () => {
    const V2LIVE = '0x5ba37e1e0f05ccb07811c94ee0a69e72845ac152';
    expect(vaultFactoriesFor(4663, null)).toEqual([V2LIVE, V1]);
    expect(vaultFactoryFor(4663, null)).toBe(V2LIVE);
    expect(allowsNoDelay(vaultFactoryFor(4663, null))).toBe(true);
    expect(allowsNoDelay(V1)).toBe(false);
    expect(vaultFactoriesFor(31337, { factory: '0xABCDEF0000000000000000000000000000000001' })).toEqual(['0xabcdef0000000000000000000000000000000001']);
  });

  it('a vault is genuine when ANY known factory says isVault (first-factory vaults stay valid)', async () => {
    const V2 = '0x00000000000000000000000000000000000000f2';
    const VAULT = '0x00000000000000000000000000000000000000aa';
    const asked: string[] = [];
    const rc = {
      client: {
        getBlock: async () => ({ number: 1n, timestamp: 100n }),
        getCode: async () => '0x6000',
        readContract: async (a: { address: string; functionName: string }) => {
          if (a.functionName === 'isVault') {
            asked.push(a.address.toLowerCase());
            return a.address.toLowerCase() === V1; // made by the first factory only
          }
          if (a.functionName === 'pendingRecovery') return ['0x', 0n];
          if (a.functionName === 'recoveryKeyHash') return `0x${'11'.repeat(32)}`;
          return 0n;
        },
      },
    } as never;
    const st = await readRecoveryState(rc, VAULT, [V2, V1]);
    expect(st?.isOmegaVault).toBe(true);
    expect(st?.madeBy).toBe(V1);
    expect(asked.sort()).toEqual([V2, V1].sort());
    expect((await readRecoveryState(rc, VAULT, [V2]))?.isOmegaVault).toBe(false);
  });

  it('an add-on factory (not in the core transactions) searches logs from the first factory\'s block', () => {
    const fromV1 = deviceLogStart(4663, V1, 200_000_000n);
    expect(deviceLogStart(4663, '0x00000000000000000000000000000000000000f2', 200_000_000n)).toBe(fromV1);
  });
});
