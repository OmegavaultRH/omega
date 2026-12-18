import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { privateKeyToAccount } from 'viem/accounts';
import {
  checkStealthAddress,
  computeStealthKey,
  deriveStealthKeysFromSignature,
  encodeStealthMetaAddress,
  formatStealthMetaAddressUri,
  generateStealthAddress,
  hashSharedSecret,
  isStealthMetaAddress,
  parseStealthMetaAddress,
  publicKeyToAddress,
  scanAnnouncements,
  stealthKeysFromSecrets,
  stealthKeysFromWalletSignature,
  stealthKeysTypedData,
  STEALTH_SCHEME_ID,
  viewerOf,
  viewTagOf,
  wipeStealthKeys,
  type AnnouncementLike,
} from './stealth.ts';
import { redact } from './redact.ts';

const V = JSON.parse(readFileSync(new URL('../test-vectors/stealth-erc5564.json', import.meta.url), 'utf8'));
const h = (x: string) => hexToBytes(x.replace(/^0x/, ''));
const N = secp256k1.Point.Fn.ORDER;
const point = (p: { x: string; y: string }) => secp256k1.Point.fromAffine({ x: BigInt(p.x), y: BigInt(p.y) });

describe('ERC-5564 official proof-of-concept vector (assets/erc-5564/minimal_poc.ipynb)', () => {
  const o = V.official;
  it('reproduces ephemeral key, shared secret, view tag, stealth address and stealth key', () => {
    const eph = h(o.senderEphemeralKey);
    expect(secp256k1.Point.fromBytes(secp256k1.getPublicKey(eph, false)).equals(point(o.senderEphemeralPublicKey))).toBe(true);
    const viewPub = secp256k1.getPublicKey(h(o.viewingKey), true);
    const shared = secp256k1.getSharedSecret(eph, viewPub, true);
    expect(secp256k1.Point.fromBytes(shared).equals(point(o.sharedSecret))).toBe(true);
    // The notebook hashes x‖y; our hashSharedSecret reproduces it in 'xy' mode.
    const hashed = hashSharedSecret(shared, 'xy');
    expect(hashed[0]).toBe(o.viewTag);
    const hs = BigInt(`0x${bytesToHex(hashed)}`);
    const pStealth = BigInt(o.spendingKey) + hs;
    expect(pStealth.toString()).toBe(o.stealthKeyDecimal);
    const stealthPub = secp256k1.Point.fromBytes(secp256k1.getPublicKey(h(o.spendingKey), true)).add(secp256k1.Point.BASE.multiply(hs % N));
    expect(stealthPub.equals(point(o.stealthPublicKey))).toBe(true);
    expect(publicKeyToAddress(stealthPub.toBytes(true))).toBe(o.stealthAddress);
  });
});

describe('scheme 1, compressed shared secret (independent reference vectors)', () => {
  for (const [i, c] of (V.compressed.cases as any[]).entries()) {
    it(`case ${i}: sender and recipient agree with the reference`, () => {
      const keys = stealthKeysFromSecrets(h(c.spendingKey), h(c.viewingKey));
      expect(keys.stealthMetaAddress).toBe(c.stealthMetaAddress);
      const g = generateStealthAddress(c.stealthMetaAddress, { ephemeralKey: h(c.ephemeralKey) });
      expect(g.ephemeralPublicKey).toBe(c.ephemeralPublicKey);
      expect(g.viewTag).toBe(c.viewTag);
      expect(g.stealthAddress.toLowerCase()).toBe(c.stealthAddress);
      expect(g.schemeId).toBe(1n);
      const shared = secp256k1.getSharedSecret(h(c.viewingKey), h(c.ephemeralPublicKey), true);
      expect(`0x${bytesToHex(hashSharedSecret(shared))}`).toBe(c.hashedSharedSecret);
      const ann: AnnouncementLike = { schemeId: 1n, stealthAddress: g.stealthAddress, ephemeralPubKey: g.ephemeralPublicKey, metadata: `0x${c.viewTag.toString(16).padStart(2, '0')}` };
      expect(checkStealthAddress(ann, viewerOf(keys))).toBe(true);
      const sk = computeStealthKey(ann, keys);
      expect(`0x${bytesToHex(sk)}`).toBe(c.stealthKey);
      expect(privateKeyToAccount(`0x${bytesToHex(sk)}`).address.toLowerCase()).toBe(c.stealthAddress);
    });
  }
});

describe('key derivation from a wallet signature', () => {
  it('splits r/s like the reference SDK (vector)', () => {
    const f = V.fromSignature;
    const k = deriveStealthKeysFromSignature(f.signature);
    expect(`0x${bytesToHex(k.spendingKey)}`).toBe(f.spendingKey);
    expect(`0x${bytesToHex(k.viewingKey)}`).toBe(f.viewingKey);
    expect(k.stealthMetaAddress).toBe(f.stealthMetaAddress);
  });

  it('refuses high-s, wrong length and out-of-range signatures', () => {
    const f = V.fromSignature.signature as string;
    const s = BigInt(`0x${f.slice(66, 130)}`);
    const highS = `${f.slice(0, 66)}${(N - s).toString(16).padStart(64, '0')}${f.slice(130)}` as `0x${string}`;
    expect(() => deriveStealthKeysFromSignature(highS)).toThrow(/high-s/);
    expect(() => deriveStealthKeysFromSignature('0x1234')).toThrow(/65 bytes/);
    expect(() => deriveStealthKeysFromSignature(`0x${'00'.repeat(64)}1b`)).toThrow(/out of range/);
  });

  it('a synthetic EOA signs the fixed typed data; recovery is deterministic and bound to the account', async () => {
    const acct = privateKeyToAccount(`0x${'42'.repeat(32)}`); // synthetic test key
    const other = privateKeyToAccount(`0x${'43'.repeat(32)}`);
    const td = stealthKeysTypedData(acct.address);
    expect(td.domain).toEqual({ name: 'OMEGA Stealth Keys', version: '1' });
    expect('chainId' in td.domain).toBe(false);
    const sig1 = await acct.signTypedData(td);
    const sig2 = await acct.signTypedData(stealthKeysTypedData(acct.address));
    expect(sig1).toBe(sig2); // RFC 6979: the user gets the same keys back on recovery
    const k = await stealthKeysFromWalletSignature(acct.address, sig1);
    expect(k.stealthMetaAddress).toBe(deriveStealthKeysFromSignature(sig1).stealthMetaAddress);
    await expect(stealthKeysFromWalletSignature(other.address, sig1)).rejects.toThrow(/not made by this account/);
    const sigOther = await other.signTypedData(stealthKeysTypedData(other.address));
    expect((await stealthKeysFromWalletSignature(other.address, sigOther)).stealthMetaAddress).not.toBe(k.stealthMetaAddress);
  });

  it('accepts the reference SDK test keys and meta-address encoding', () => {
    const r = V.referenceSdkKeys;
    expect(stealthKeysFromSecrets(h(r.spendingKey), h(r.viewingKey)).stealthMetaAddress).toBe(r.stealthMetaAddress);
  });
});

describe('meta-address parsing', () => {
  const meta = V.compressed.cases[1].stealthMetaAddress as `0x${string}`;
  it('round-trips the st: URI and the raw form', () => {
    const uri = formatStealthMetaAddressUri(meta, 'robinhood');
    expect(uri).toBe(`st:robinhood:${meta}`);
    expect(parseStealthMetaAddress(uri).hex).toBe(meta);
    expect(parseStealthMetaAddress(`st:eth:${meta}`).hex).toBe(meta);
  });
  it('a single 33-byte key is used for both spending and viewing', () => {
    const one = meta.slice(0, 68);
    const p = parseStealthMetaAddress(one);
    expect(bytesToHex(p.viewingPublicKey)).toBe(bytesToHex(p.spendingPublicKey));
  });
  it('rejects off-curve keys, wrong lengths, uncompressed keys and bad URIs', () => {
    expect(isStealthMetaAddress(`0x02${'00'.repeat(32)}${meta.slice(68)}`)).toBe(false); // x = 0 is not on secp256k1
    expect(isStealthMetaAddress(meta.slice(0, 100))).toBe(false);
    expect(isStealthMetaAddress(`0x04${'11'.repeat(64)}`)).toBe(false);
    expect(isStealthMetaAddress(`st:eth:${meta}:x`)).toBe(false);
    expect(isStealthMetaAddress(`st:ETH:${meta}`)).toBe(false);
    expect(isStealthMetaAddress('')).toBe(false);
    expect(() => generateStealthAddress('0x1234')).toThrow(/33 or 66 bytes/);
  });
  it('encodes uncompressed inputs as compressed', () => {
    const k = stealthKeysFromSecrets(h(V.compressed.cases[0].spendingKey), h(V.compressed.cases[0].viewingKey));
    expect(encodeStealthMetaAddress(secp256k1.getPublicKey(k.spendingKey, false), secp256k1.getPublicKey(k.viewingKey, false))).toBe(k.stealthMetaAddress);
  });
});

describe('scanning', () => {
  const me = stealthKeysFromSecrets(h(`0x${'a1'.repeat(32)}`), h(`0x${'b2'.repeat(32)}`));
  const someoneElse = stealthKeysFromSecrets(h(`0x${'c3'.repeat(32)}`), h(`0x${'d4'.repeat(32)}`));
  const ann = (meta: `0x${string}`, metaOverride?: (tag: number) => `0x${string}`): AnnouncementLike => {
    const g = generateStealthAddress(meta);
    return { schemeId: STEALTH_SCHEME_ID, stealthAddress: g.stealthAddress, ephemeralPubKey: g.ephemeralPublicKey, metadata: metaOverride ? metaOverride(g.viewTag) : `0x${g.viewTag.toString(16).padStart(2, '0')}eeeeeeee` };
  };

  it('finds only my payments among noise, spam and other schemes', () => {
    const mine = [ann(me.stealthMetaAddress), ann(me.stealthMetaAddress), ann(me.stealthMetaAddress, () => '0x')];
    const noise = Array.from({ length: 300 }, () => ann(someoneElse.stealthMetaAddress));
    const spam: AnnouncementLike[] = [
      { schemeId: 1n, stealthAddress: mine[0]!.stealthAddress, ephemeralPubKey: '0x1234', metadata: '0x00' },
      { schemeId: 1n, stealthAddress: mine[0]!.stealthAddress, ephemeralPubKey: `0x02${'00'.repeat(32)}`, metadata: '0x00' },
      { ...mine[0]!, schemeId: 2n },
      // right ephemeral key, wrong stealth address: the view tag matches but the full check must fail
      { ...mine[1]!, stealthAddress: someoneElse.stealthMetaAddress.slice(0, 42) as `0x${string}` },
    ];
    const all = [...noise.slice(0, 150), mine[0]!, ...spam, mine[1]!, ...noise.slice(150), mine[2]!];
    const r = scanAnnouncements(all, viewerOf(me));
    expect(r.matches).toEqual(mine);
    expect(r.scanned).toBe(all.length);
    expect(r.skippedOtherScheme).toBe(1);
    // ~300/256 false view-tag hits from noise + 3 mine + the wrong-address spam; the fast path skips nearly everything
    expect(r.viewTagHits).toBeGreaterThanOrEqual(4);
    expect(r.viewTagHits).toBeLessThan(20);
    for (const m of r.matches) {
      const sk = computeStealthKey(m, me);
      expect(privateKeyToAccount(`0x${bytesToHex(sk)}`).address).toBe(m.stealthAddress);
    }
  });

  it('a wrong view tag short-circuits even when the address would match', () => {
    const a = ann(me.stealthMetaAddress, (t) => `0x${((t + 1) % 256).toString(16).padStart(2, '0')}`);
    expect(checkStealthAddress(a, viewerOf(me))).toBe(false);
    expect(checkStealthAddress({ ...a, metadata: '0x' }, viewerOf(me))).toBe(true);
  });

  it('computeStealthKey refuses an address these keys do not control', () => {
    const a = ann(someoneElse.stealthMetaAddress);
    expect(() => computeStealthKey(a, me)).toThrow(/do not control/);
  });

  it('every generated address is fresh (fresh ephemeral key each time)', () => {
    const seen = new Set(Array.from({ length: 20 }, () => generateStealthAddress(me.stealthMetaAddress).stealthAddress));
    expect(seen.size).toBe(20);
  });

  it('viewTagOf reads the first metadata byte', () => {
    expect(viewTagOf('0xab01')).toBe(0xab);
    expect(viewTagOf('0x')).toBeUndefined();
  });
});

describe('key hygiene', () => {
  it('wipeStealthKeys zeroes the secrets; viewerOf copies and carries no spending key', () => {
    const k = stealthKeysFromSecrets(h(`0x${'a1'.repeat(32)}`), h(`0x${'b2'.repeat(32)}`));
    const v = viewerOf(k);
    expect('spendingKey' in v).toBe(false);
    wipeStealthKeys(k);
    expect(k.spendingKey.every((b) => b === 0)).toBe(true);
    expect(k.viewingKey.every((b) => b === 0)).toBe(true);
    expect(v.viewingKey.some((b) => b !== 0)).toBe(true);
  });
  it('redaction hides stealth secrets by field name and by shape', () => {
    const out = redact({ spendingKey: '0x' + '11'.repeat(32), viewingKey: 'x', stealthKey: 'y', ephemeralKey: 'z', ephemeralPublicKey: '0x02ab', viewTag: 7 }) as Record<string, unknown>;
    expect(out.spendingKey).toBe('[REDACTED]');
    expect(out.viewingKey).toBe('[REDACTED]');
    expect(out.stealthKey).toBe('[REDACTED]');
    expect(out.ephemeralKey).toBe('[REDACTED]');
    expect(out.ephemeralPublicKey).toBe('0x02ab');
    expect(out.viewTag).toBe(7);
  });
});
