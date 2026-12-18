/**
 * Red team round 4 (2026-12): official BIP-32 test vector 1 against the exact @scure/bip32 builds the extension and
 * mobile wallets resolve (their HD accounts are m/44'/60'/0'/0/i). The extension test file already checks the BIP-39
 * Trezor vectors and the well-known "test … junk" addresses; the BIP-32 derivation itself had no official vector.
 */
import { describe, expect, it } from 'vitest';

// apps/mobile is a separate npm project: its packages exist only after `npm ci` there. Without them the mobile half
// of this check is skipped instead of failing a fresh clone.
type HD = typeof import('@scure/bip32').HDKey;
const load = async (p: string): Promise<HD | null> => {
  try {
    return ((await import(/* @vite-ignore */ p)) as { HDKey: HD }).HDKey;
  } catch {
    return null;
  }
};
const ExtHDKey = await load('../../apps/extension/node_modules/@scure/bip32/index.js');
const MobHDKey = await load('../../apps/mobile/node_modules/@scure/bip32/index.js');

const SEED = Uint8Array.from(Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'));
const TV1: [string, string, string][] = [
  ['m', 'xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8',
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi'],
  ["m/0'", 'xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw',
    'xprv9uHRZZhk6KAJC1avXpDAp4MDc3sQKNxDiPvvkX8Br5ngLNv1TxvUxt4cV1rGL5hj6KCesnDYUhd7oWgT11eZG7XnxHrnYeSvkzY7d2bhkJ7'],
  ["m/0'/1", 'xpub6ASuArnXKPbfEwhqN6e3mwBcDTgzisQN1wXN9BJcM47sSikHjJf3UFHKkNAWbWMiGj7Wf5uMash7SyYq527Hqck2AxYysAA7xmALppuCkwQ',
    'xprv9wTYmMFdV23N2TdNG573QoEsfRrWKQgWeibmLntzniatZvR9BmLnvSxqu53Kw1UmYPxLgboyZQaXwTCg8MSY3H2EU4pWcQDnRnrVA1xe8fs'],
];

describe('BIP-32 test vector 1 (official), extension and mobile builds', () => {
  for (const [name, HD] of [['extension', ExtHDKey], ['mobile', MobHDKey]] as const) {
    for (const [path, xpub, xprv] of TV1) {
      it.skipIf(!HD)(`${name}: ${path}`, () => {
        const node = HD!.fromMasterSeed(SEED).derive(path);
        expect(node.publicExtendedKey).toBe(xpub);
        expect(node.privateExtendedKey).toBe(xprv);
      });
    }
  }
});
