/**
 * Red team RT6, fixed behaviour:
 *  - M1: the bridge route form (Across / Relay / Omega bridge) gives a typed recipient the same checks as Send
 *    (EIP-55 checksum typo, zero address, token contracts, look-alikes of saved addresses).
 *  - M2: the lock form's token picker cleans token text from HoodLock's index and from the chain, and marks tokens
 *    that copy a listed or well-known symbol (look-alike letters, hidden characters) as look-alikes.
 *  - L1: a copied finder key is taken off the clipboard again after a minute.
 */
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { bridgeRecipient } from './bridgeRecipient.ts';
import { cleanTokenText, isLockLookalike, parseHoodLockWalletTokens } from './hoodlockTokens.ts';
import { TOKENS_4663 } from './tokens.ts';
import { copySecret } from '../lib/clipboard.ts';

const ME = '0x1111111111111111111111111111111111111111';
const GOOD = getAddress('0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359');
const TYPO = `${GOOD.slice(0, 41)}${GOOD[41] === '9' ? '8' : '9'}`;

describe('M1: bridge route recipient', () => {
  it('PoC: a mistyped checksum used to pass the bridge form (regex only); now refused', () => {
    // The old check: /^0x[0-9a-fA-F]{40}$/ — the typo matches it.
    expect(/^0x[0-9a-fA-F]{40}$/.test(TYPO)).toBe(true);
    expect('error' in bridgeRecipient(TYPO, ME)).toBe(true);
  });
  it('refuses the zero address and token contracts (funds would be lost)', () => {
    expect('error' in bridgeRecipient('0x0000000000000000000000000000000000000000', ME)).toBe(true);
    expect('error' in bridgeRecipient('0x5fc5360d0400a0fd4f2af552add042d716f1d168', ME)).toBe(true);
  });
  it('empty means your own address; a correct address passes, lower-cased', () => {
    expect(bridgeRecipient('', ME)).toEqual({ to: ME });
    expect(bridgeRecipient(` ${GOOD} `, ME)).toEqual({ to: GOOD.toLowerCase() });
    expect('error' in bridgeRecipient('', null)).toBe(true);
  });
});

const LISTED = TOKENS_4663.filter((t) => t.address !== 'native').map((t) => ({ address: String(t.address), symbol: t.symbol }));
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const FAKE = '0x9999999999999999999999999999999999999999';

describe('M2: lock form token picker', () => {
  it('PoC: an index entry with bidi / zero-width characters and a Cyrillic look-alike symbol', () => {
    const answer = {
      items: [
        { token: { address: FAKE, symbol: 'US​DС', name: '‮Global Dollar', decimals: 6 }, value: '1000000' },
        { token: { address: '0x8888888888888888888888888888888888888888', symbol: 'MEME', name: 'Meme', decimals: 18 }, value: '5' },
        { token: { address: 'not-an-address', symbol: 'X', decimals: 18 }, value: '5' },
        { token: { address: '0x7777777777777777777777777777777777777777', symbol: 'ZERO', decimals: 18 }, value: '0' },
      ],
    };
    const rows = parseHoodLockWalletTokens(answer);
    expect(rows.map((r) => r.address)).toEqual([FAKE, '0x8888888888888888888888888888888888888888']);
    // Hidden and bidi characters are gone from what is shown.
    expect(rows[0]!.symbol).not.toMatch(/[​‮]/);
    expect(rows[0]!.name).toBe('Global Dollar');
    // The copy of USDG is a look-alike; a plain unlisted token is not; the real USDG never is.
    expect(isLockLookalike(FAKE, rows[0]!.symbol, LISTED)).toBe(true);
    expect(isLockLookalike(FAKE, rows[0]!.rawSymbol, LISTED)).toBe(true);
    expect(isLockLookalike('0x8888888888888888888888888888888888888888', 'MEME', LISTED)).toBe(false);
    expect(isLockLookalike(USDG, 'USDG', LISTED)).toBe(false);
  });
  it('a "$OMEGA" or "ＥＴＨ" copy is a look-alike', () => {
    expect(isLockLookalike(FAKE, '$OMEGA', LISTED)).toBe(true);
    expect(isLockLookalike(FAKE, 'ＥＴＨ', LISTED)).toBe(true);
  });
  it('cleans text read from the chain', () => {
    expect(cleanTokenText('LO⁠CK\u{e0041}', 24)).toBe('LOCK');
    expect(cleanTokenText(undefined, 24)).toBe('');
    expect([...cleanTokenText('A'.repeat(100), 24)].length).toBeLessThanOrEqual(25);
  });
  it('a malformed answer gives an empty list, never a throw', () => {
    expect(parseHoodLockWalletTokens(null)).toEqual([]);
    expect(parseHoodLockWalletTokens({ items: 'x' })).toEqual([]);
    expect(parseHoodLockWalletTokens({ items: [{ token: { address: FAKE, decimals: 6 }, value: '1e9' }] })).toEqual([]);
  });
});

describe('L1: finder key on the clipboard', () => {
  const fakeClip = () => {
    let v = 'before';
    return { get: () => v, writeText: async (t: string) => void (v = t), readText: async () => v };
  };
  it('is cleared after the timeout when it is still there', async () => {
    const c = fakeClip();
    let fire: (() => void) | undefined;
    expect(await copySecret('omega-scan-key', c, 60_000, (fn) => (fire = fn))).toBe(true);
    expect(c.get()).toBe('omega-scan-key');
    fire!();
    await new Promise((r) => setTimeout(r, 0));
    expect(c.get()).toBe('');
  });
  it('leaves something the user copied since then alone', async () => {
    const c = fakeClip();
    let fire: (() => void) | undefined;
    await copySecret('omega-scan-key', c, 60_000, (fn) => (fire = fn));
    await c.writeText('something else');
    fire!();
    await new Promise((r) => setTimeout(r, 0));
    expect(c.get()).toBe('something else');
  });
  it('clears even without read permission', async () => {
    let v = '';
    const c = { writeText: async (t: string) => void (v = t), readText: async () => Promise.reject(new Error('denied')) };
    let fire: (() => void) | undefined;
    await copySecret('omega-scan-key', c, 60_000, (fn) => (fire = fn));
    fire!();
    await new Promise((r) => setTimeout(r, 0));
    expect(v).toBe('');
  });
});
