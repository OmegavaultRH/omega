import { describe, expect, it } from 'vitest';
import { lpTermsHash, LP_COLLECT_ALL, vaultAuthDigestViaViem } from '@omega/crypto';
import { buildLpRequest, positionManagerFor, type LpRequestInput } from './protectedLiquidity.ts';

const base: LpRequestInput = {
  chainId: 4663,
  vault: '0x1000000000000000000000000000000000000001',
  deviceKeyHash: `0x${'11'.repeat(32)}`,
  tokenId: '1818570',
  mode: 'full_exit',
  liquidity: '388921850475022',
  amount0Min: '499000000000000000',
  amount1Min: '700000000',
  recipient: '',
  nonce: '4',
  nowSeconds: 1_800_000_000n,
};

describe('protected liquidity request (LP_WITHDRAW)', () => {
  it('uses the verified 4663 position manager and binds the exact terms', () => {
    expect(positionManagerFor(4663)).toBe('0x73991a25c818bf1f1128deaab1492d45638de0d3');
    const r = buildLpRequest(base);
    expect(r.action.actionType).toBe(10);
    expect(r.action.amount).toBe(1_818_570n);
    expect(r.action.recipient).toBe('0x1000000000000000000000000000000000000001');
    expect(r.recipientIsVault).toBe(true);
    expect(r.terms).toEqual({ liquidity: 388_921_850_475_022n, amount0Min: 499_000_000_000_000_000n, amount1Min: 700_000_000n, deadline: 1_800_000_900n, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: true });
    expect(r.action.dataHash).toBe(lpTermsHash(r.terms));
    expect(r.action.expiry).toBe(1_800_000_900n);
    expect(r.digest).toBe(vaultAuthDigestViaViem({ chainId: 4663, vault: base.vault as `0x${string}` }, r.action));
    expect(r.description).toContain('burn the empty position NFT');
    expect(r.rows.find((x) => x.label === 'Proceeds to')!.value).toContain('(this vault)');
  });
  it('collect fees only: no decrease, no mins, no deadline, explicit recipient shown as unprotected', () => {
    const r = buildLpRequest({ ...base, mode: 'collect_fees', liquidity: '', amount0Min: '', amount1Min: '', recipient: '0x000000000000000000000000000000000000bEEF' });
    expect(r.terms.liquidity).toBe(0n);
    expect(r.terms.deadline).toBe(0n);
    expect(r.terms.burn).toBe(false);
    expect(r.recipientIsVault).toBe(false);
    expect(r.rows.find((x) => x.label === 'Proceeds to')!.note).toMatch(/not protected/);
  });
  it('refuses bad input before anything is signed', () => {
    expect(() => buildLpRequest({ ...base, liquidity: '0' })).toThrow(/greater than 0/);
    expect(() => buildLpRequest({ ...base, amount0Min: '-1' })).toThrow(/whole number/);
    expect(() => buildLpRequest({ ...base, recipient: 'nope' })).toThrow(/recipient/);
    expect(() => buildLpRequest({ ...base, recipient: '0x73991a25c818bf1f1128deaab1492d45638de0d3' })).toThrow(/position manager/);
    expect(() => buildLpRequest({ ...base, chainId: 1 })).toThrow(/no Uniswap v3 position manager/);
    expect(() => buildLpRequest({ ...base, ttlSeconds: 3600n })).toThrow(/too far/);
  });
  it('partial removal keeps the position', () => {
    const r = buildLpRequest({ ...base, mode: 'partial', liquidity: '1000' });
    expect(r.terms.burn).toBe(false);
    expect(r.terms.liquidity).toBe(1000n);
  });
});
