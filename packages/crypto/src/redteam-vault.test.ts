/**
 * Red-team regression tests for the vault client mirror.
 * TEST KEYS ONLY: degenerate keys are built from public data; their "secret key" is derivable by anyone.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { hexToBytes } from '@noble/hashes/utils.js';
import { shake256 } from '@noble/hashes/sha3.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  FORBIDDEN_EXECUTE_SELECTORS, buildVaultAction, describeVaultAction, isForbiddenSelector, selectorToExtra, validateVaultAction, type VaultDomain,
} from './authPayload.ts';
import { MLDSA65_MIN_LARGE_T1, isAcceptableMldsa65PublicKey, mldsa65LargeT1Count, mldsaKeygen, deviceKeyHash, mldsaVerify } from './mldsa.ts';
import { PairingSessionStore, createPairingOffer, createPairingResponse, verifyPairingResponse } from './pairing.ts';

const domain: VaultDomain = { chainId: 46630, vault: '0x1000000000000000000000000000000000000001' };
const dkh = `0x${'11'.repeat(32)}` as const;
const TARGET = '0x3000000000000000000000000000000000000003' as const;
const base = { deviceKeyHash: dkh, nonce: 0n, expiry: 1_800_000_000n } as const;

/** sk = rho | K | tr | s1 = 0 | s2 = s2coef | t0 = 0 for a pk with every t1 coefficient = t1coef. */
function degenerateKeyPair(rhoByte: number, t1coef: number, s2coef: number) {
  const rho = new Uint8Array(32).fill(rhoByte);
  const pk = new Uint8Array(1952);
  pk.set(rho, 0);
  let bit = 0;
  for (let i = 0; i < 1536; i++) for (let b = 0; b < 10; b++, bit++) if ((t1coef >> b) & 1) pk[32 + (bit >> 3)]! |= 1 << (bit & 7);
  const sk = new Uint8Array(4032);
  sk.set(rho, 0);
  sk.set(new Uint8Array(32).fill(0x5a), 32);
  sk.set(shake256(pk, { dkLen: 64 }), 64);
  sk.fill(0x44, 128, 768);
  const n2 = (4 - s2coef) & 15;
  sk.fill(n2 | (n2 << 4), 768, 1536);
  bit = 0;
  for (let i = 0; i < 1536; i++) for (let b = 0; b < 13; b++, bit++) if ((4096 >> b) & 1) sk[1536 + (bit >> 3)]! |= 1 << (bit & 7);
  return { publicKey: pk, secretKey: sk };
}

describe('VR-01 / VR-05: EXECUTE allowlist parity with OmegaVault.isForbiddenSelector', () => {
  it('every forbidden selector is refused for allow, accepted for disallow', () => {
    expect(FORBIDDEN_EXECUTE_SELECTORS.length).toBe(41); // 31 + 10 from red-team RT2-V-01
    for (const sel of FORBIDDEN_EXECUTE_SELECTORS) {
      if (sel === '0x00000000') continue; // zero extra is refused by the required-field rule
      expect(() => buildVaultAction('SET_CALL_PERMISSION', { ...base, target: TARGET, amount: 1n, extra: selectorToExtra(sel) }), sel).toThrow(/cannot be allowlisted/);
      expect(() => buildVaultAction('SET_CALL_PERMISSION', { ...base, target: TARGET, amount: 0n, extra: selectorToExtra(sel) })).not.toThrow();
    }
    expect(() => buildVaultAction('SET_CALL_PERMISSION', { ...base, target: TARGET, amount: 1n, extra: `0x${'0'.repeat(64)}` })).toThrow(/extra is required/);
    expect(isForbiddenSelector('0x959B8C3F')).toBe(true); // case-insensitive
    expect(isForbiddenSelector('0x6057361d')).toBe(false);
  });
  it('ERC-1155 / ERC-777 / ERC-677 selectors that were allowlistable before the fix are now refused', () => {
    for (const sel of ['0xf242432a', '0x2eb2c2d6', '0x959b8c3f', '0x9bd9bbc6', '0x4000aea0'] as const) {
      expect(() => buildVaultAction('SET_CALL_PERMISSION', { ...base, target: TARGET, amount: 1n, extra: selectorToExtra(sel) })).toThrow();
    }
  });
  it('target = vault (with domain) and target = verifier (with option) are refused, as on chain', () => {
    expect(() => buildVaultAction('SET_CALL_PERMISSION', { ...base, target: domain.vault, amount: 1n, extra: selectorToExtra('0x6057361d') }, { domain })).toThrow(/vault itself/);
    const verifier = '0x4000000000000000000000000000000000000004' as const;
    expect(() => buildVaultAction('SET_CALL_PERMISSION', { ...base, target: verifier, amount: 1n, extra: selectorToExtra('0x6057361d') }, { verifier })).toThrow(/verifier/);
    expect(() => buildVaultAction('EXECUTE', { ...base, target: domain.vault, dataHash: `0x${'ab'.repeat(32)}` }, { domain })).toThrow(/vault itself/);
  });
  it('the shared vector file carries the same list (the Solidity parity test reads it)', () => {
    const file = JSON.parse(readFileSync(new URL('../test-vectors/auth-payload.json', import.meta.url), 'utf8'));
    expect(file.spec.forbiddenExecuteSelectors).toEqual([...FORBIDDEN_EXECUTE_SELECTORS]);
  });
});

describe('VR-02: APPROVE is an ERC-20 allowance', () => {
  it('the review text says ERC-20 (the vault refuses ERC-721/1155 and checks allowance == amount)', () => {
    const a = buildVaultAction('APPROVE', { ...base, asset: TARGET, recipient: '0x000000000000000000000000000000000000bEEF', amount: 7n });
    expect(describeVaultAction(domain, a)).toContain('base units of ERC-20');
  });
});

describe('VR-03: degenerate ML-DSA-65 public keys', () => {
  it('a t1 = 0 key and a t1 = 1023 key can be signed for by anyone (noble verify accepts), and are refused', () => {
    for (const [t1, s2] of [[0, 0], [1023, -1]] as const) {
      const k = degenerateKeyPair(7, t1, s2);
      const msg = new Uint8Array(32).fill(1);
      const sig = ml_dsa65.sign(msg, k.secretKey, { context: new TextEncoder().encode('OMEGA/PQVAULT/v1'), extraEntropy: false });
      expect(mldsaVerify(k.publicKey, msg, sig, new TextEncoder().encode('OMEGA/PQVAULT/v1'))).toBe(true);
      expect(isAcceptableMldsa65PublicKey(k.publicKey)).toBe(false);
    }
  });
  it('the contract PoC keys are refused by the client mirror too', () => {
    const j = JSON.parse(readFileSync(new URL('../../../contracts/test/vault/redteam/vectors/degenerate-keys.json', import.meta.url), 'utf8'));
    for (const k of j.keys) expect(isAcceptableMldsa65PublicKey(hexToBytes(k.pk.slice(2)))).toBe(false);
  });
  it('real keys pass with a wide margin; boundary 768 / 767 matches the Solidity test construction', () => {
    let min = 1536;
    for (let i = 0; i < 64; i++) min = Math.min(min, mldsa65LargeT1Count(mldsaKeygen().publicKey));
    expect(min).toBeGreaterThan(1200);
    const build = (n: number) => {
      const pk = new Uint8Array(1952);
      for (let i = 0; i < 1536; i++) {
        const c = i < n ? (i % 2 === 0 ? 64 : 959) : (i % 2 === 0 ? 63 : 960);
        for (let b = 0; b < 10; b++) if ((c >> b) & 1) pk[32 + ((i * 10 + b) >> 3)]! |= 1 << ((i * 10 + b) & 7);
      }
      return pk;
    };
    expect(MLDSA65_MIN_LARGE_T1).toBe(768);
    expect(isAcceptableMldsa65PublicKey(build(768))).toBe(true);
    expect(isAcceptableMldsa65PublicKey(build(767))).toBe(false);
    expect(mldsa65LargeT1Count(build(1536))).toBe(1536);
    expect(isAcceptableMldsa65PublicKey(new Uint8Array(1951))).toBe(false);
  });
  it('pairing refuses a degenerate key even though its possession proof verifies', () => {
    const approver = mldsaKeygen();
    const store = new PairingSessionStore();
    const now = 1_800_000_000n;
    const offer = createPairingOffer({ chainId: 46630, vault: domain.vault, approverKeyHash: deviceKeyHash(approver.publicKey), nowSeconds: now });
    store.add(offer);
    const resp = createPairingResponse(offer, degenerateKeyPair(9, 0, 0), 'evil');
    expect(() => verifyPairingResponse(resp.response, store, now + 5n)).toThrow(/degenerate/);
    // control: a real key passes
    const store2 = new PairingSessionStore();
    const offer2 = createPairingOffer({ chainId: 46630, vault: domain.vault, approverKeyHash: deviceKeyHash(approver.publicKey), nowSeconds: now });
    store2.add(offer2);
    expect(() => verifyPairingResponse(createPairingResponse(offer2, mldsaKeygen(), 'ok').response, store2, now + 5n)).not.toThrow();
  });
});

describe('VR-04: canonical form parity spot checks', () => {
  it('validateVaultAction refuses every non-zero unused field (randomized, all types)', () => {
    const allowed: Record<number, string[]> = { 1: ['asset', 'amount', 'recipient'], 2: ['asset', 'amount', 'recipient'], 3: ['amount', 'target', 'dataHash'], 4: ['dataHash', 'extra'], 5: ['dataHash'], 6: ['amount', 'target', 'extra'], 7: ['dataHash'], 8: ['amount', 'dataHash', 'extra'], 9: ['asset', 'amount', 'recipient'] };
    const val: Record<string, unknown> = { asset: TARGET, amount: 5n, recipient: TARGET, target: TARGET, dataHash: `0x${'22'.repeat(32)}`, extra: `0x${'33'.repeat(32)}` };
    for (let t = 1; t <= 9; t++) {
      for (const f of ['asset', 'amount', 'recipient', 'target', 'dataHash', 'extra']) {
        if (allowed[t]!.includes(f)) continue;
        const a = { actionType: t, deviceKeyHash: dkh, asset: '0x' + '0'.repeat(40), amount: 0n, recipient: '0x' + '0'.repeat(40), target: '0x' + '0'.repeat(40), dataHash: `0x${'0'.repeat(64)}`, extra: `0x${'0'.repeat(64)}`, maxFee: 0n, feeRecipient: '0x' + '0'.repeat(40), nonce: 0n, expiry: 1n, [f]: val[f] } as never;
        expect(() => validateVaultAction(a), `type ${t} field ${f}`).toThrow(/must be zero/);
      }
    }
  });
});
