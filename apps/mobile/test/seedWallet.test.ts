/**
 * Built-in wallet (pure layer). Synthetic material only: the BIP-39 public test phrase ("abandon … about") and
 * freshly generated phrases that are never funded or stored.
 */
import { describe, expect, it } from 'vitest';
import type { KdfParams } from '@omega/crypto';
import { hexToBytes } from 'viem';
import {
  accountsFor,
  backupChallenge,
  checkBackupAnswers,
  hdAddress,
  isBip39Word,
  isValidMnemonic,
  keyForAccount,
  newMnemonic,
  nextHdAccount,
  normalizeMnemonic,
  openWithDataKey,
  parsePrivateKey,
  passwordStrength,
  sealWallet,
  signerFor,
  suggestWords,
  unwrapWithPassword,
  verifyAccounts,
  WalletError,
  type SealedWallet,
} from '../src/wallet/seedWallet';

const TEST_PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
// Public derivation vectors for the test phrase at m/44'/60'/0'/0/{0,1}.
const ADDR0 = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const ADDR1 = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
const FAST: KdfParams = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 };
const PW = 'correct horse battery';

describe('phrase and keys', () => {
  it('derives the standard Ethereum accounts from the BIP-39 test vector', () => {
    expect(hdAddress(TEST_PHRASE, 0)).toBe(ADDR0);
    expect(hdAddress(TEST_PHRASE, 1)).toBe(ADDR1);
  });

  it('validates phrases with the checksum and normalises spacing and case', () => {
    expect(isValidMnemonic(TEST_PHRASE)).toBe(true);
    expect(isValidMnemonic(`  ${TEST_PHRASE.toUpperCase().replace(/ /g, '   ')} `)).toBe(true);
    expect(isValidMnemonic(TEST_PHRASE.replace('about', 'abandon'))).toBe(false);
    expect(isValidMnemonic('abandon abandon')).toBe(false);
    expect(normalizeMnemonic(' A  b ')).toBe('a b');
  });

  it('generates 24- and 12-word phrases that validate', () => {
    expect(newMnemonic().split(' ')).toHaveLength(24);
    expect(newMnemonic(12).split(' ')).toHaveLength(12);
    expect(isValidMnemonic(newMnemonic())).toBe(true);
  });

  it('suggests words and checks the word list', () => {
    expect(suggestWords('aban')).toEqual(['abandon']);
    expect(suggestWords('')).toEqual([]);
    expect(isBip39Word('zoo')).toBe(true);
    expect(isBip39Word('omega')).toBe(false);
  });

  it('parses private keys and rejects out-of-range ones', () => {
    expect(parsePrivateKey(`0x${'11'.repeat(32)}`)).toBe(`0x${'11'.repeat(32)}`);
    expect(() => parsePrivateKey('0x00')).toThrow(WalletError);
    expect(() => parsePrivateKey(`0x${'00'.repeat(32)}`)).toThrow(/not a valid/);
    expect(() => parsePrivateKey(`0x${'ff'.repeat(32)}`)).toThrow(/not a valid/);
  });

  it('rates password strength and enforces the 10-character minimum', () => {
    expect(passwordStrength('')).toBe(0);
    expect(passwordStrength('short')).toBe(1);
    expect(passwordStrength('abcdefghij')).toBe(2);
    expect(passwordStrength('Abcdefghij12')).toBe(3);
    expect(passwordStrength('Abcdefghij12!@#$')).toBe(4);
    expect(() => sealWallet({ mnemonic: TEST_PHRASE, keys: [] }, 'short', FAST, 0)).toThrow(/10 characters/);
  });
});

describe('encryption at rest', () => {
  const sealed = () => sealWallet({ mnemonic: TEST_PHRASE, keys: [] }, PW, FAST, 1);

  it('round-trips with the password and re-derives the accounts', () => {
    const { record, dk } = sealed();
    expect(record.accounts).toEqual([{ address: ADDR0, label: 'Account 1', kind: 'hd', index: 0 }]);
    expect(JSON.stringify(record)).not.toContain('abandon');
    const dk2 = unwrapWithPassword(record, PW);
    expect(Buffer.from(dk2).equals(Buffer.from(dk))).toBe(true);
    expect(openWithDataKey(record, dk2).mnemonic).toBe(TEST_PHRASE);
  });

  it('rejects a wrong password', () => {
    const { record } = sealed();
    expect(() => unwrapWithPassword(record, 'wrong password!')).toThrow(/Wrong password/);
  });

  it('fails when any authenticated header field is edited', () => {
    const { record } = sealed();
    const edits: Partial<SealedWallet>[] = [{ hasMnemonic: false }, { kdf: { ...record.kdf, t: 2 } }, { salt: record.salt.replace(/^./, record.salt[0] === 'A' ? 'B' : 'A') }];
    for (const e of edits) expect(() => unwrapWithPassword({ ...record, ...e }, PW)).toThrow(WalletError);
  });

  it('refuses to sign when the public account list was tampered with', () => {
    const { record, dk } = sealed();
    const forged = { ...record, accounts: [{ ...record.accounts[0]!, address: ADDR1 as `0x${string}` }] };
    expect(() => openWithDataKey(forged, dk)).toThrow(/does not match/);
  });

  it('signs with the derived key and adds HD accounts in order', async () => {
    const { record, dk } = sealed();
    const s = openWithDataKey(record, dk);
    const signer = signerFor(s, record.accounts[0]!);
    expect(signer.address).toBe(ADDR0);
    const sig = await signer.signMessage({ message: 'synthetic test' });
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
    const next = nextHdAccount(s, record.accounts);
    expect(next).toEqual({ address: ADDR1, label: 'Account 2', kind: 'hd', index: 1 });
    expect(() => verifyAccounts({ accounts: [...record.accounts, next] }, s)).not.toThrow();
    const pk = keyForAccount(s, next);
    expect(pk).toHaveLength(32);
  });

  it('supports imported private keys', () => {
    const key = `0x${'22'.repeat(32)}` as const;
    const accounts = accountsFor({ keys: [key] });
    expect(accounts[0]!.kind).toBe('imported');
    const { record, dk } = sealWallet({ keys: [key] }, PW, FAST, 1);
    const s = openWithDataKey(record, dk);
    expect(Buffer.from(keyForAccount(s, record.accounts[0]!)).equals(Buffer.from(hexToBytes(key)))).toBe(true);
    expect(() => nextHdAccount(s, record.accounts)).toThrow(/cannot add/);
  });
});

describe('backup check', () => {
  it('asks for three distinct positions and checks the answers', () => {
    let n = 0;
    const pos = backupChallenge(12, () => [3, 3, 7, 0][n++ % 4]!);
    expect(pos).toEqual([0, 3, 7]);
    const words = TEST_PHRASE.split(' ');
    expect(checkBackupAnswers(TEST_PHRASE, pos, pos.map((p) => words[p]!))).toBe(true);
    expect(checkBackupAnswers(TEST_PHRASE, [11], ['abandon'])).toBe(false);
    expect(checkBackupAnswers(TEST_PHRASE, [11], [' ABOUT '])).toBe(true);
  });
});
