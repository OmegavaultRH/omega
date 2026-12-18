import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { keccak256, toBytes } from 'viem';
import {
  LP_COLLECT_ALL, LP_WITHDRAW_TYPE, LP_WITHDRAW_TYPEHASH, VAULT_ACTIONS, buildLpWithdrawAction, describeLpWithdraw, describeVaultAction, isForbiddenSelector,
  lpTermsHash, validateLpTerms, validateVaultAction, vaultAuthDigest, vaultAuthDigestViaViem, type LpWithdrawTerms, type VaultAction,
} from './authPayload.ts';

const domain = { chainId: 4663, vault: '0x1000000000000000000000000000000000000001' as const };
const NPM = '0x73991a25c818bf1f1128deaab1492d45638de0d3' as const;
const BEEF = '0x000000000000000000000000000000000000bEEF' as const;
const dkh = `0x${'11'.repeat(32)}` as const;
const E = 2_000_000_000n;
const full: LpWithdrawTerms = { liquidity: 10n ** 12n, amount0Min: 5n, amount1Min: 7n, deadline: E - 30n, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: true };

describe('LP_WITHDRAW (type 10): protected-liquidity exit on signed terms', () => {
  it('type string and hash match the Solidity constant; dataHash binds every term', () => {
    expect(VAULT_ACTIONS.LP_WITHDRAW).toBe(10);
    expect(LP_WITHDRAW_TYPE).toBe('OmegaLpWithdraw(uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline,uint128 amount0Max,uint128 amount1Max,bool burn)');
    expect(LP_WITHDRAW_TYPEHASH).toBe(keccak256(toBytes(LP_WITHDRAW_TYPE)));
    const h = lpTermsHash(full);
    for (const k of ['liquidity', 'amount0Min', 'amount1Min', 'deadline', 'amount0Max', 'amount1Max'] as const) {
      expect(lpTermsHash({ ...full, [k]: full[k] - 1n }), k).not.toBe(h);
    }
    expect(lpTermsHash({ ...full, burn: false })).not.toBe(h);
  });

  it('builder: canonical fields, recipient may be the vault, digest agrees with viem EIP-712', () => {
    const a = buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 42n, recipient: domain.vault, terms: full, nonce: 3n, expiry: E }, { domain });
    expect(a).toMatchObject({ actionType: 10, asset: NPM, amount: 42n, recipient: domain.vault, dataHash: lpTermsHash(full), target: `0x${'0'.repeat(40)}`, extra: `0x${'0'.repeat(64)}` });
    expect(vaultAuthDigest(domain, a)).toBe(vaultAuthDigestViaViem(domain, a));
    // the same fields under TRANSFER_NFT give a different digest (type bound)
    expect(vaultAuthDigestViaViem(domain, { ...a, actionType: 9 })).not.toBe(vaultAuthDigest(domain, a));
    const text = describeLpWithdraw(domain, a, full);
    expect(text).toContain('LP_WITHDRAW on chain 4663');
    expect(text).toContain('proceeds to this vault');
    expect(text).toContain('remove liquidity 1000000000000 (min 5 token0 / 7 token1');
    expect(text).toContain('collect all owed token0 and all owed token1 to this vault');
    expect(text).toContain('burn the empty position NFT');
    expect(describeVaultAction(domain, a)).toContain('terms hash');
  });

  it('refuses unsafe recipients and wrong position managers', () => {
    const a = buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 1n, recipient: BEEF, terms: full, nonce: 0n, expiry: E });
    expect(() => validateVaultAction({ ...a, recipient: `0x${'0'.repeat(40)}` })).toThrow(/recipient is required for LP_WITHDRAW/);
    expect(() => validateVaultAction({ ...a, recipient: NPM })).toThrow(/recipient cannot be the position manager/);
    expect(() => validateVaultAction({ ...a, asset: domain.vault }, { domain })).toThrow(/position manager cannot be the vault/);
    expect(() => validateVaultAction({ ...a, asset: `0x${'0'.repeat(40)}` })).toThrow(/asset is required for LP_WITHDRAW/);
    expect(() => validateVaultAction({ ...a, target: BEEF })).toThrow(/target must be zero for LP_WITHDRAW/);
    expect(() => validateVaultAction({ ...a, extra: `0x${'0'.repeat(63)}1` })).toThrow(/extra must be zero for LP_WITHDRAW/);
  });

  it('terms canonicalization mirrors the vault', () => {
    expect(() => validateLpTerms(full, E)).not.toThrow();
    expect(() => validateLpTerms({ ...full, deadline: E + 1n }, E)).toThrow(/later than the authorization expiry/);
    expect(() => validateLpTerms({ ...full, deadline: 0n })).toThrow(/deadline is required/);
    expect(() => validateLpTerms({ ...full, liquidity: 0n })).toThrow(/must be zero when no liquidity/);
    expect(() => validateLpTerms({ liquidity: 0n, amount0Min: 0n, amount1Min: 0n, deadline: 0n, amount0Max: 0n, amount1Max: 0n, burn: false })).toThrow(/does nothing/);
    expect(() => validateLpTerms({ ...full, liquidity: 1n << 128n })).toThrow(/uint128/);
    expect(() => buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 1n, recipient: BEEF, terms: { ...full, deadline: E + 5n }, nonce: 0n, expiry: E })).toThrow(/expiry/);
  });

  it('review text refuses terms that do not match the signed dataHash', () => {
    const a = buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 1n, recipient: BEEF, terms: full, nonce: 0n, expiry: E });
    expect(() => describeLpWithdraw(domain, a, { ...full, amount0Min: 0n })).toThrow(/do not match the signed dataHash/);
  });

  it('v3 exit selectors cannot be allowlisted for EXECUTE (only LP_WITHDRAW calls them)', () => {
    for (const s of ['0x0c49ccbe', '0xfc6f7865', '0x42966c68'] as const) expect(isForbiddenSelector(s)).toBe(true);
    // adding liquidity stays possible through EXECUTE
    expect(isForbiddenSelector('0x88316456')).toBe(false); // mint
    expect(isForbiddenSelector('0x219f5d17')).toBe(false); // increaseLiquidity
  });

  it('shared vectors: LP entries carry their terms; terms hash to dataHash; invalid terms are refused', () => {
    const file = JSON.parse(readFileSync(new URL('../test-vectors/auth-payload.json', import.meta.url), 'utf8'));
    const big = (x: Record<string, unknown>) => ({ ...x, amount: BigInt(x.amount as string), maxFee: BigInt(x.maxFee as string), nonce: BigInt(x.nonce as string), expiry: BigInt(x.expiry as string) }) as VaultAction;
    const terms = (t: Record<string, unknown>): LpWithdrawTerms => ({ liquidity: BigInt(t.liquidity as string), amount0Min: BigInt(t.amount0Min as string), amount1Min: BigInt(t.amount1Min as string), deadline: BigInt(t.deadline as string), amount0Max: BigInt(t.amount0Max as string), amount1Max: BigInt(t.amount1Max as string), burn: t.burn as boolean });
    const lp = file.valid.filter((v: { action: { actionType: number } }) => v.action.actionType === 10);
    expect(lp).toHaveLength(3);
    for (const v of lp) {
      expect(lpTermsHash(terms(v.lpTerms))).toBe(v.action.dataHash);
      expect(v.lpTermsHash).toBe(v.action.dataHash);
      expect(() => describeLpWithdraw(v.domain, big(v.action), terms(v.lpTerms))).not.toThrow();
    }
    expect(file.lpInvalidTerms).toHaveLength(5);
    for (const v of file.lpInvalidTerms) expect(() => validateLpTerms(terms(v.terms), BigInt(v.action.expiry)), v.name).toThrow(v.reason);
    expect(file.spec.lpWithdrawTypehash).toBe(LP_WITHDRAW_TYPEHASH);
  });
});
