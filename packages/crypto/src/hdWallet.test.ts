/**
 * Shared built-in wallet helpers (extension + web app): BIP-39/32 public vectors and encryption at rest.
 * Moved from apps/extension/src/test/wallet.test.ts unchanged. Keys are public test vectors only.
 */
import { describe, expect, it } from 'vitest';
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { bytesToHex, hexToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hdAddress, hdPrivateKey, isValidMnemonic, newMnemonic, openSecrets, parsePrivateKey, sealSecrets, unwrapSession, wrapSession, WalletCryptoError } from './hdWallet.ts';

const PASS = 'correct horse battery staple';
const TEST_MNEMONIC = 'test test test test test test test test test test test junk'; // public anvil/hardhat test phrase
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ACCT1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const FAST = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const;

// ---------------------------------------------------------------- vectors
describe('BIP-39 / BIP-32 vectors (Trezor + well-known test phrase)', () => {
  it('Trezor vectors: 12 and 24 words, passphrase "TREZOR" seeds', () => {
    const m12 = entropyToMnemonic(new Uint8Array(16), wordlist);
    expect(m12).toBe('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    expect(bytesToHex(mnemonicToSeedSync(m12, 'TREZOR'))).toBe('0xc55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04');
    const m24 = entropyToMnemonic(new Uint8Array(32), wordlist);
    expect(m24).toBe(`${'abandon '.repeat(23)}art`);
    expect(bytesToHex(mnemonicToSeedSync(m24, 'TREZOR'))).toBe('0xbda85446c68413707090a52022edd26a1c9462295029f2e60cd7c4f2bbd3097170af7a4d73245cafa9c3cca8d561a7c3de6f5d4a10be8ed2a5e608d68f92fcc8');
    const m24b = entropyToMnemonic(hexToBytes('0x8080808080808080808080808080808080808080808080808080808080808080'), wordlist);
    expect(m24b).toBe('letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless');
    expect(bytesToHex(mnemonicToSeedSync(m24b, 'TREZOR'))).toBe('0xc0c519bd0e91a2ed54357d9d1ebef6f5af218a153624cf4f2da911a0ed8f7a09e2ef61af0aca007096df430022f7a2b6fb91661a9589097069720d015e4e982f');
    expect([m12, m24, m24b].every(isValidMnemonic)).toBe(true);
  });

  it('"test test … junk" → 0xf39F…2266 at m/44\'/60\'/0\'/0/0 and 0x7099…79C8 at /1', () => {
    expect(hdAddress(TEST_MNEMONIC, 0)).toBe(ACCT0);
    expect(hdAddress(TEST_MNEMONIC, 1)).toBe(ACCT1);
    expect(privateKeyToAccount(bytesToHex(hdPrivateKey(TEST_MNEMONIC, 0))).address).toBe(ACCT0);
  });

  it('import validation: checksum, word count, English list', () => {
    expect(isValidMnemonic('abandon '.repeat(11) + 'abandon')).toBe(false); // bad checksum
    expect(isValidMnemonic(entropyToMnemonic(new Uint8Array(20), wordlist))).toBe(false); // valid 15 words: not accepted
    expect(isValidMnemonic('  TEST test test test test test test test test test test   junk ')).toBe(true); // normalized
    expect(isValidMnemonic('test test test test test test test test test test test jonk')).toBe(false);
  });
});

// ---------------------------------------------------------------- encryption at rest
describe('encryption at rest (Argon2id → AES-256-GCM, header as AAD)', () => {
  const secrets = { mnemonic: TEST_MNEMONIC, keys: [] as Hex[] };
  it('round-trips; wrong password → bad_passphrase', () => {
    const r = sealSecrets(secrets, PASS, FAST);
    expect(openSecrets(r, PASS, { allowWeakKdf: true })).toEqual(secrets);
    expect(() => openSecrets(r, 'wrong password!!', { allowWeakKdf: true })).toThrow(expect.objectContaining({ code: 'bad_passphrase' }));
    expect(r.ct).not.toContain('test');
    expect(fromB64(r.salt)).toHaveLength(16);
    expect(fromB64(r.nonce)).toHaveLength(12);
  });

  it('a tampered ciphertext, salt, nonce, kind or KDF field fails', () => {
    const r = sealSecrets(secrets, PASS, FAST);
    const flip = (s: string) => (s[3] === 'A' ? s.slice(0, 3) + 'B' + s.slice(4) : s.slice(0, 3) + 'A' + s.slice(4));
    for (const bad of [{ ...r, ct: flip(r.ct) }, { ...r, salt: flip(r.salt) }, { ...r, nonce: flip(r.nonce) }, { ...r, hasMnemonic: false }, { ...r, kdf: { ...r.kdf, t: 2 } }]) {
      expect(() => openSecrets(bad, PASS, { allowWeakKdf: true })).toThrow(expect.objectContaining({ code: 'bad_passphrase' }));
    }
  });

  it('KDF bounds: absurd parameters are refused before running; weak ones need the test override', () => {
    const r = sealSecrets(secrets, PASS, FAST);
    const t0 = Date.now();
    expect(() => openSecrets({ ...r, kdf: { ...r.kdf, mKiB: 4 * 1024 * 1024 } }, PASS)).toThrow(expect.objectContaining({ code: 'internal' }));
    expect(() => openSecrets({ ...r, kdf: { ...r.kdf, t: 1000 } }, PASS)).toThrow(expect.objectContaining({ code: 'internal' }));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(() => openSecrets(r, PASS)).toThrow(expect.objectContaining({ code: 'weak_kdf' }));
  });
});

function fromB64(s: string) {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

describe('extras used by the web wallet', () => {
  it('newMnemonic: 24 words by default, 12 on request, both valid', () => {
    expect(newMnemonic().split(' ')).toHaveLength(24);
    expect(newMnemonic(12).split(' ')).toHaveLength(12);
    expect(isValidMnemonic(newMnemonic(12))).toBe(true);
  });
  it('parsePrivateKey rejects zero, the curve order and short input with WalletCryptoError', () => {
    expect(() => parsePrivateKey('0x' + '0'.repeat(64))).toThrow(WalletCryptoError);
    expect(() => parsePrivateKey('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')).toThrow(expect.objectContaining({ code: 'invalid_payload' }));
    expect(() => parsePrivateKey('0x1234')).toThrow(expect.objectContaining({ code: 'invalid_payload' }));
    expect(parsePrivateKey(' 0X' + 'A'.repeat(64) + ' ')).toBe('0x' + 'a'.repeat(64));
  });
  it('session wrap round-trips and is bound to its associated data', () => {
    const ad = new TextEncoder().encode('A');
    const w = wrapSession({ mnemonic: TEST_MNEMONIC, keys: [] }, ad);
    expect(unwrapSession(w.sessionKey, w.nonce, w.wrapped, ad)).toEqual({ mnemonic: TEST_MNEMONIC, keys: [] });
    expect(() => unwrapSession(w.sessionKey, w.nonce, w.wrapped, new TextEncoder().encode('B'))).toThrow();
  });
});
