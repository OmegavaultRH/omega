import { describe, expect, it } from 'vitest';
import { addressParts, checksumStatus, toChecksumAddress } from './address.ts';

const VECTORS = [
  '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
  '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
];

describe('EIP-55', () => {
  it('matches the EIP-55 vectors', () => {
    for (const v of VECTORS) {
      expect(toChecksumAddress(v.toLowerCase())).toBe(v);
      expect(checksumStatus(v)).toBe('valid');
    }
  });
  it('detects a mixed-case mismatch', () => {
    expect(checksumStatus('0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toBe('mismatch');
    expect(checksumStatus('0x123')).toBe('invalid');
  });
  it('splits head/tail for highlighting', () => {
    expect(addressParts(VECTORS[0]!)).toEqual({ prefix: '0x', head: '5aAe', middle: 'b6053F3E94C9b9A09f33669435E7Ef1B', tail: 'eAed' });
  });
});
