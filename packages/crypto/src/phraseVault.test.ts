import { describe, expect, it } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import { hdAddress, newMnemonic } from './hdWallet.ts';
import { buildRecoveryRequest } from './recovery.ts';
import { possessionDigest, recoveryDigest } from './authPayload.ts';
import { isAcceptableMldsa65PublicKey, verifyVaultDigest } from './mldsa.ts';
import { isVaultPhrase, recoveryKeyFromPhrase, signPossessionWithPhrase, signRecoveryWithPhrase } from './phraseVault.ts';

const P24 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const P12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const VAULT = '0x00000000000000000000000000000000000000aa' as const;

describe('vault recovery key from a 24-word phrase', () => {
  it('only 24 valid words', () => {
    expect(isVaultPhrase(P24)).toBe(true);
    expect(isVaultPhrase(P12)).toBe(false);
    expect(isVaultPhrase(P24.replace(/art$/, 'abandon'))).toBe(false);
    expect(() => recoveryKeyFromPhrase(P12, 4663)).toThrow(/24-word/);
  });
  it('same phrase → same accepted key; another chain or phrase → another key; spacing and case do not matter', () => {
    const a = recoveryKeyFromPhrase(P24, 4663);
    expect(recoveryKeyFromPhrase(`  ${P24.toUpperCase().replace(/ /g, '   ')} `, 4663).keyHash).toBe(a.keyHash);
    expect(isAcceptableMldsa65PublicKey(a.publicKey)).toBe(true);
    expect(recoveryKeyFromPhrase(P24, 1).keyHash).not.toBe(a.keyHash);
    const other = newMnemonic(24);
    expect(recoveryKeyFromPhrase(other, 4663).keyHash).not.toBe(a.keyHash);
    // Pinned so a change to the derivation can't go unnoticed (it would orphan every phrase vault).
    expect(a.keyHash).toMatchSnapshot();
    // The Ethereum account from the same words is unrelated to it.
    expect(hdAddress(P24, 0)).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
  it('signs the createVault possession proof and a recovery request that verify', () => {
    const domain = { chainId: 4663, vault: VAULT };
    const ch = `0x${'11'.repeat(32)}` as const;
    const p = signPossessionWithPhrase(P24, domain, ch);
    expect(verifyVaultDigest(p.publicKey, hexToBytes(possessionDigest(domain, 2, p.keyHash, ch).slice(2)), p.signature)).toBe(true);
    const req = buildRecoveryRequest({ newDeviceKeyHash: `0x${'22'.repeat(32)}`, recoveryNonce: 0n, nowSeconds: 1_800_000_000n });
    const r = signRecoveryWithPhrase(P24, domain, p.keyHash, req);
    expect(r.digest).toBe(recoveryDigest(domain, p.keyHash, req));
    expect(verifyVaultDigest(r.publicKey, hexToBytes(r.digest.slice(2)), r.signature)).toBe(true);
    expect(() => signRecoveryWithPhrase(newMnemonic(24), domain, p.keyHash, req)).toThrow(/not the recovery phrase/);
  });
});
