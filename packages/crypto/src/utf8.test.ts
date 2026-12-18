import { describe, expect, it } from 'vitest';
import { utf8Decode, Utf8Error } from './utf8.ts';
import { FrameAssembler } from './pairing.ts';

const native = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(b);

describe('utf8Decode', () => {
  it('matches TextDecoder(fatal) on valid input', () => {
    for (const s of ['', 'abc', 'Ω-01 vault', 'café', '日本語', '𝔘𝔫𝔦', 'a\u0000b', '﻿bom kept', '\u{10FFFF}']) {
      const b = new TextEncoder().encode(s);
      expect(utf8Decode(b)).toBe(native(b));
    }
  });
  it('rejects every malformed class that TextDecoder(fatal) rejects', () => {
    const bad = [
      [0x80], [0xbf], [0xc0, 0x80], [0xc1, 0xbf], // stray continuation, overlong 2-byte
      [0xe0, 0x80, 0x80], [0xf0, 0x80, 0x80, 0x80], // overlong 3/4-byte
      [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf], // surrogates
      [0xf4, 0x90, 0x80, 0x80], [0xf5, 0x80, 0x80, 0x80], [0xff], // > U+10FFFF, invalid lead
      [0xc3], [0xe6, 0x97], [0xf0, 0x9f, 0x98], // truncated
      [0xc3, 0x41], [0x61, 0xe6, 0x41, 0x41], // bad continuation
    ];
    for (const a of bad) {
      const b = new Uint8Array(a);
      expect(() => native(b)).toThrow();
      expect(() => utf8Decode(b)).toThrow(Utf8Error);
    }
  });
  it('agrees with TextDecoder(fatal) on random byte strings', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 0xff;
    for (let t = 0; t < 5000; t++) {
      const b = new Uint8Array(1 + (rnd() % 8)).map(() => rnd());
      let want: string | null = null;
      try { want = native(b); } catch { /* invalid */ }
      if (want === null) expect(() => utf8Decode(b)).toThrow(Utf8Error);
      else expect(utf8Decode(b)).toBe(want);
    }
  });
});

describe('FrameAssembler.progress', () => {
  it('reports frames received and total', () => {
    const fa = new FrameAssembler();
    expect(fa.progress()).toEqual({ got: 0, total: null });
    expect(fa.add('omega-pairresp:v1/1/3/AAEC')).toBeNull();
    expect(fa.progress()).toEqual({ got: 1, total: 3 });
    fa.add('omega-pairresp:v1/1/3/AAEC'); // duplicate frame does not double-count
    expect(fa.progress()).toEqual({ got: 1, total: 3 });
    fa.add('omega-pairresp:v1/0/3/AQ');
    expect(fa.add('omega-pairresp:v1/2/3/Ag')).not.toBeNull();
    expect(fa.progress()).toEqual({ got: 3, total: 3 });
  });
});
