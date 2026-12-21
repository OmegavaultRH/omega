import { describe, expect, it } from 'vitest';
import { possessionDigest } from '@omega/crypto';
import * as sdk from './index.ts';

describe('SDK: staged vault creation (Base)', () => {
  it('exports the staged factory API, and its digest is the crypto possession digest over the creator-bound challenge', () => {
    const params = { deviceKeyHash: `0x${'11'.repeat(32)}`, recoveryKeyHash: `0x${'22'.repeat(32)}`, challenge: `0x${'33'.repeat(32)}`, recoveryDelay: 0n, userSalt: `0x${'44'.repeat(32)}` } as const;
    const vault = '0x00000000000000000000000000000000000a11ce';
    const creator = '0x000000000000000000000000000000000000c0de';
    expect(sdk.stagedVaultFactoryFor(8453)).toMatch(/^0x[0-9a-f]{40}$/);
    for (const role of [1, 2] as const) {
      const keyHash = role === 1 ? params.deviceKeyHash : params.recoveryKeyHash;
      expect(sdk.stagedPossessionDigest({ chainId: 8453, vault, creator, params, role })).toBe(possessionDigest({ chainId: 8453, vault }, role, keyHash, sdk.stagedChallengeHash(creator, params.challenge)));
    }
    expect(sdk.TX_GAS_CAP).toBe(16_777_216n);
  });
});
