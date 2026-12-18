import { describe, expect, it } from 'vitest';
import { assessRecipient, displayedMatchesPayload } from '../src/lib/clipboard';
import { checkAddressInput, chunkAddress } from '../src/lib/address';

const FRIEND = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'; // EIP-55 test vector
const book = [{ address: FRIEND, label: 'Friend', source: 'user' as const }];
const LOOKALIKE = '0x5aaeb6053f3e00000000000000000000000beaed';

describe('address input', () => {
  it('accepts valid checksum, flags absent checksum, rejects bad checksum', () => {
    expect(checkAddressInput(FRIEND)).toMatchObject({ ok: true, checksum: 'valid' });
    expect(checkAddressInput(FRIEND.toLowerCase())).toMatchObject({ ok: true, checksum: 'absent' });
    expect(checkAddressInput(FRIEND.replace('aAeb', 'aaeb'))).toEqual({ ok: false, reason: 'bad_checksum' });
  });
  it('rejects hidden characters and zero address', () => {
    expect(checkAddressInput(`0x5290​8400098527886E0F7030069857D2E4169EE7`)).toEqual({ ok: false, reason: 'hidden_characters' });
    expect(checkAddressInput(`‮${FRIEND}`)).toEqual({ ok: false, reason: 'hidden_characters' });
    expect(checkAddressInput(`0x${'0'.repeat(40)}`)).toEqual({ ok: false, reason: 'zero_address' });
  });
  it('chunks for comparison', () => expect(chunkAddress(FRIEND)).toHaveLength(10));
});

describe('clipboard substitution', () => {
  it('blocks when pasted differs from what the app copied', () => {
    const r = assessRecipient(LOOKALIKE, { addressBook: [], lastCopiedByApp: FRIEND, pasted: true });
    expect(r.level).toBe('block');
    expect(r.substitution?.samePrefixSuffix).toBe(true);
    expect(r.messages[0]).toMatch(/clipboard may have been altered/);
  });
  it('ok when pasted equals what was copied (case-insensitive)', () => {
    const r = assessRecipient(FRIEND.toLowerCase(), { addressBook: book, lastCopiedByApp: FRIEND, pasted: true });
    expect(r.substitution).toBeUndefined();
    expect(r.known?.label).toBe('Friend');
  });
  it('warns on poisoning lookalike from the address book', () => {
    const r = assessRecipient(LOOKALIKE, { addressBook: book });
    expect(r.level).toBe('warn');
    expect(r.lookalikes[0]?.similarTo.label).toBe('Friend');
  });
  it('blocks invalid input', () => expect(assessRecipient('0x123', { addressBook: book }).level).toBe('block'));
  it('review: displayed must equal payload', () => {
    expect(displayedMatchesPayload(FRIEND, FRIEND.toLowerCase())).toBe(true);
    expect(displayedMatchesPayload(FRIEND, LOOKALIKE)).toBe(false);
  });
});
