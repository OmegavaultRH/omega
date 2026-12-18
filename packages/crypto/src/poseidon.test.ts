import { describe, expect, it } from 'vitest';
import { BN254_SCALAR_FIELD, poseidon, poseidon1, poseidon2, poseidon3 } from './poseidon.ts';
import { closeSealSession, createSealSession, isSealedFile, openSealedJson, sealJson } from './sealed.ts';
import type { KdfParams } from './container.ts';

// Reference values from circomlibjs 0.1.7 buildPoseidon() (contracts/circuits/node_modules), 2026-12-14.
describe('poseidon (circomlib-compatible)', () => {
  it('matches circomlibjs for 1, 2 and 3 inputs', () => {
    expect(poseidon1(1n)).toBe(18586133768512220936620570745912940619677854269274689475585506675881198879027n);
    expect(poseidon2(1n, 2n)).toBe(7853200120776062878684798364095072458815029376092732009249414926327459813530n);
    expect(poseidon3(1n, 2n, 3n)).toBe(6542985608222806190361240322586112750744169038454362455181422643027100751666n);
  });
  it('refuses non-field inputs and unsupported widths', () => {
    expect(() => poseidon([BN254_SCALAR_FIELD])).toThrow(/field element/);
    expect(() => poseidon([-1n])).toThrow(/field element/);
    expect(() => poseidon([])).toThrow();
    expect(() => poseidon([1n, 2n, 3n, 4n])).toThrow();
  });
});

describe('OMGS sealed JSON', () => {
  const fast: KdfParams = { kind: 'scrypt', log2N: 10, r: 8, p: 1 }; // test-only speed
  it('round-trips, re-seals with a fresh nonce and refuses a wrong passphrase', () => {
    const s = createSealSession('correct horse battery', fast);
    const a = sealJson(s, { notes: [{ v: '1' }] });
    const b = sealJson(s, { notes: [{ v: '1' }] });
    expect(isSealedFile(a)).toBe(true);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
    const o = openSealedJson(a, 'correct horse battery');
    expect(o.value).toEqual({ notes: [{ v: '1' }] });
    expect(openSealedJson(sealJson(o.session, { x: 2 }), 'correct horse battery').value).toEqual({ x: 2 });
    expect(() => openSealedJson(a, 'wrong passphrase!!')).toThrow(/wrong passphrase/);
    closeSealSession(s);
    expect(s.key.every((x) => x === 0)).toBe(true);
  });
  it('detects tampering and refuses short passphrases and hostile KDF headers', () => {
    const s = createSealSession('correct horse battery', fast);
    const a = sealJson(s, { a: 1 });
    const t = a.slice();
    t[t.length - 1]! ^= 1;
    expect(() => openSealedJson(t, 'correct horse battery')).toThrow();
    const h = a.slice();
    h[5] = 1; // argon2id with absurd parameters read from the header
    h.set([0xff, 0xff, 0xff, 0xff], 6);
    expect(() => openSealedJson(h, 'correct horse battery')).toThrow(/out of range/);
    expect(() => createSealSession('short')).toThrow(/at least/);
  });
});
