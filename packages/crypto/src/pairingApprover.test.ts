import { describe, expect, it } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  createPairingAnswer,
  DEVICE_KDF_OWASP_FLOOR,
  openContainer,
  PairingApprover,
  PairingError,
  parsePairingOffer,
  possessionDigest,
  vaultAuthDigest,
  verifyVaultDigest,
  VAULT_ACTIONS,
} from './index.ts';

const VAULT = '0x00000000000000000000000000000000000a11ce' as const;
const A = `0x${'5e'.repeat(32)}` as const;
const NOW = 1_800_000_000n;
const FAST = { kdf: DEVICE_KDF_OWASP_FLOOR };

describe('PairingApprover + createPairingAnswer (shared by web, extension, mobile)', () => {
  it('new device answers with text; the vault device verifies, checks the typed code and builds ENROLL_DEVICE once', () => {
    const approver = new PairingApprover({ chainId: 4663, vault: VAULT, approverKeyHash: A });
    const { qr } = approver.start(NOW);
    const offer = parsePairingOffer(qr, { supportedChainIds: [4663], nowSeconds: NOW });
    const answer = createPairingAnswer(offer, 'Laptop', { passphrase: 'device passphrase 2', ...FAST });
    expect(answer.text.split('\n')).toEqual(answer.frames);
    // The container holds the new key, bound to this chain and vault.
    const { header, seed } = openContainer(answer.container, 'device passphrase 2', { chainId: 4663, vault: VAULT, keyHash: answer.keyHash });
    seed.fill(0);
    expect(header.role).toBe(1);
    const v = approver.addText(`  ${answer.text}\n`, NOW + 10n);
    expect(v.sas).toBe(answer.sas);
    expect(v.fingerprint).toBe(answer.fingerprint);
    expect(v.newDeviceKeyHash).toBe(answer.keyHash);
    // Proof of possession is bound to the vault domain and the pairing challenge hash.
    const pop = possessionDigest({ chainId: 4663, vault: VAULT }, 1, answer.keyHash, v.challengeHash);
    expect(verifyVaultDigest(answer.publicKey, hexToBytes(pop.slice(2)), v.response.possessionSignature)).toBe(true);
    // A wrong typed code is refused and does not use the session up.
    expect(() => approver.approve({ sasConfirmed: true, nonce: 2n, nowSeconds: NOW + 20n, typedCode: '000 000' === answer.sas ? '000 001' : '000 000' })).toThrow(PairingError);
    const action = approver.approve({ sasConfirmed: true, nonce: 2n, nowSeconds: NOW + 20n, typedCode: answer.sas.replace(' ', '') });
    expect(action.actionType).toBe(VAULT_ACTIONS.ENROLL_DEVICE);
    expect(action.dataHash).toBe(answer.keyHash);
    expect(action.extra).toBe(v.challengeHash);
    expect(action.deviceKeyHash).toBe(A);
    expect(action.expiry).toBe(offer.expiry); // min(session expiry, now + 15 min)
    expect(vaultAuthDigest({ chainId: 4663, vault: VAULT }, action)).toMatch(/^0x[0-9a-f]{64}$/);
    // Single use: the same answer and a second approval are refused.
    expect(() => approver.approve({ sasConfirmed: true, nonce: 3n, nowSeconds: NOW + 30n })).toThrow(/already used/);
    expect(() => approver.addText(answer.text, NOW + 30n)).toThrow(/already used/);
  });

  it('refuses an incomplete answer, an expired session, an unconfirmed code, and an answer to another offer', () => {
    const approver = new PairingApprover({ chainId: 4663, vault: VAULT, approverKeyHash: A });
    const { qr } = approver.start(NOW);
    const offer = parsePairingOffer(qr, { supportedChainIds: [4663], nowSeconds: NOW });
    const answer = createPairingAnswer(offer, 'Phone', { passphrase: 'device passphrase 3', ...FAST });
    expect(() => approver.addText(answer.frames.slice(0, -1).join('\n'), NOW)).toThrow(/incomplete/);
    expect(() => approver.addText(answer.text, offer.expiry + 1n)).toThrow(/expired/);
    approver.addText(answer.text, NOW);
    expect(() => approver.approve({ sasConfirmed: false, nonce: 1n, nowSeconds: NOW })).toThrow(/confirm/);
    // A fresh start forgets the old offer: the old answer no longer matches any session.
    approver.start(NOW + 1n);
    expect(() => approver.addText(answer.text, NOW + 2n)).toThrow(PairingError);
    // Passphrase policy for the new device key.
    expect(() => createPairingAnswer(offer, 'Phone', { passphrase: 'short' })).toThrow(/10 characters/);
  });
});
