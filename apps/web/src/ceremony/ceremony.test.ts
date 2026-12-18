import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { blake2b } from '@noble/hashes/blake2.js';
import {
  PTAU_BLAKE2B, ROUND_SCHEMA, chainProblems, cleanName, parseAllowedOrigins, parseLink, parseManifest, parseVerifyLog, prettyHash, publicStatement,
  resolveFileUrl, resolveRoundUrl, slotProblem, toHex, type Attestation,
} from './protocol.ts';
import { KeyboardMixer, circuitEntropy, mixMaster } from './entropy.ts';
import { buildCsp, ceremonyOrigins } from '../../csp.config.ts';

const h = (c: string, n = 128) => c.repeat(n);
function manifest(round = 2) {
  return {
    schema: ROUND_SCHEMA,
    title: 'Omega privacy pools phase 2',
    dryRun: true,
    createdAt: '2026-12-15T00:00:00.000Z',
    round,
    circuits: ['withdraw_main', 'withdraw_pq_main', 'ragequit_main'].map((id, i) => ({
      id,
      circuitHash: h(String(i + 1)),
      zkey: { file: `${id}_${String(round).padStart(4, '0')}.zkey`, url: `${id}_${String(round).padStart(4, '0')}.zkey`, sha256: h('a', 64), blake2b: h('b'), bytes: 10_777_000 },
      r1cs: { url: `../common/${id}.r1cs`, sha256: h('c', 64), r1csSha256: h('c', 64), bytes: 3_200_000 },
    })),
    ptau: { file: 'powersOfTau28_hez_final_15.ptau', url: '../common/powersOfTau28_hez_final_15.ptau', sha256: h('d', 64), blake2b: PTAU_BLAKE2B, bytes: 37_831_832 },
    chain: Array.from({ length: round }, (_, i) => ({ index: i + 1, name: `p${i + 1}`, hashes: { withdraw_main: h(String(i + 4)), withdraw_pq_main: h(String(i + 6)), ragequit_main: h(String(i + 7)) } })),
    upload: null,
    transcript: null,
    contact: null,
  };
}

describe('ceremony round manifest', () => {
  it('accepts a well-formed round', () => {
    const r = parseManifest(manifest());
    expect(r.ok).toBe(true);
  });
  it('rejects a wrong file for the round, a foreign ptau, a broken chain', () => {
    const a = manifest();
    a.circuits[0]!.zkey.file = 'withdraw_main_0001.zkey';
    expect(parseManifest(a)).toMatchObject({ ok: false });
    const b = manifest();
    b.ptau.blake2b = h('e');
    expect(parseManifest(b)).toMatchObject({ ok: false, error: expect.stringContaining('phase-1') });
    const c = manifest();
    c.chain.pop();
    expect(parseManifest(c)).toMatchObject({ ok: false });
    expect(parseManifest({ schema: 'x' })).toMatchObject({ ok: false });
  });
  it('slot must be the next contribution', () => {
    const m = parseManifest(manifest(2));
    if (!m.ok) throw new Error(m.error);
    expect(slotProblem(m.m, 3)).toBeNull();
    expect(slotProblem(m.m, null)).toBeNull();
    expect(slotProblem(m.m, 2)).toMatch(/already done/);
    expect(slotProblem(m.m, 5)).toMatch(/only ready for #3/);
  });
});

describe('ceremony link and hosts', () => {
  it('parses round, slot and a fragment token', () => {
    expect(parseLink('?round=https%3A%2F%2Ffiles.example%2Fr%2Fmanifest.json&slot=3', '#token=abcdefghijklmnop1234')).toEqual({ round: 'https://files.example/r/manifest.json', host: null, slot: 3, token: 'abcdefghijklmnop1234' });
    expect(parseLink('?slot=0', '#token=short')).toEqual({ round: null, host: null, slot: null, token: null });
  });
  it('allows only this origin or configured ceremony origins', () => {
    const allowed = parseAllowedOrigins('https://files.example, junk, http://127.0.0.1:9000/');
    expect(allowed).toEqual(['https://files.example', 'http://127.0.0.1:9000']);
    expect(resolveRoundUrl('/ceremony-files/round-0001/manifest.json', 'https://app.omegavault.tech', [])).toMatchObject({ ok: true });
    expect(resolveRoundUrl('https://files.example/r/manifest.json', 'https://app.omegavault.tech', allowed)).toMatchObject({ ok: true });
    expect(resolveRoundUrl('https://evil.example/m.json', 'https://app.omegavault.tech', allowed)).toMatchObject({ ok: false, error: expect.stringContaining('no-server mode') });
    expect(resolveRoundUrl('https://u:p@files.example/m.json', 'https://app.omegavault.tech', allowed)).toMatchObject({ ok: false });
    expect(() => resolveFileUrl('https://other.example/x.zkey', new URL('https://files.example/r/manifest.json'))).toThrow(/another host/);
    expect(resolveFileUrl('../common/a.r1cs', new URL('https://files.example/r/manifest.json')).href).toBe('https://files.example/common/a.r1cs');
  });
  it('CSP adds ceremony origins; production keeps https only', () => {
    expect(ceremonyOrigins('production', 'https://files.example,http://127.0.0.1:9000')).toEqual(['https://files.example']);
    expect(ceremonyOrigins('devnet', 'http://127.0.0.1:9000')).toEqual(['http://127.0.0.1:9000']);
    const csp = buildCsp('production', undefined, { ceremony: ceremonyOrigins('production', 'https://files.example') });
    expect(csp).toMatch(/connect-src [^;]*https:\/\/files\.example/);
    expect(csp).toContain("worker-src 'self'");
  });
});

describe('ceremony hashes and verify log', () => {
  it('prints hashes like snarkjs (4 lines of 4 x 8 hex)', () => {
    const p = prettyHash('0123456789abcdef'.repeat(8));
    expect(p.split('\n')).toHaveLength(4);
    expect(p.split('\n')[0]).toBe('01234567 89abcdef 01234567 89abcdef');
  });
  it('parses the snarkjs zkey verify log and checks the chain', () => {
    const m = parseManifest(manifest(1));
    if (!m.ok) throw new Error(m.error);
    const block = (x: string) => prettyHash(x).split('\n').map((l) => '\t\t' + l).join('\n');
    const mine = h('9');
    const lines = ['Circuit Hash: \n' + block(h('1')), '-------------------------', `contribution #2 me:\n${block(mine)}`, '-------------------------', `contribution #1 p1:\n${block(h('4'))}`, '-------------------------', 'ZKey Ok!'];
    const parsed = parseVerifyLog(lines);
    expect(parsed).toMatchObject({ ok: true, circuitHash: h('1') });
    expect(parsed.contributions.map((c) => c.index)).toEqual([1, 2]);
    expect(chainProblems(m.m, 'withdraw_main', parsed, mine)).toEqual([]);
    expect(chainProblems(m.m, 'withdraw_main', parsed, h('8'))).toContain('your contribution is not the last one in the key');
    expect(chainProblems(m.m, 'withdraw_pq_main', parsed, mine).join(' ')).toMatch(/circuit hash|differs/);
  });
});

describe('ceremony entropy', () => {
  it('keyboard mixer keeps only a hash and a count', () => {
    const k = new KeyboardMixer();
    k.add('a', 1.5);
    k.add('b', 2.25);
    expect(k.count).toBe(2);
    const d = k.digest();
    expect(d).toHaveLength(64);
    expect(k.count).toBe(0);
    expect(JSON.stringify(k)).not.toMatch(/"a"|"b"/);
  });
  it('per-circuit seeds differ by index and by fresh randomness, and match the CLI mixing', () => {
    const master = mixMaster(new Uint8Array(64).fill(1), new Uint8Array(64).fill(2));
    expect(toHex(master)).toBe(toHex(blake2b.create({ dkLen: 64 }).update(new Uint8Array(64).fill(1)).update(new Uint8Array(64).fill(2)).digest()));
    const f = new Uint8Array(64).fill(3);
    expect(circuitEntropy(master, f, 0)).not.toBe(circuitEntropy(master, f, 1));
    expect(circuitEntropy(master, f, 0)).not.toBe(circuitEntropy(master, new Uint8Array(64).fill(4), 0));
    expect(circuitEntropy(master, f, 0)).toMatch(/^[0-9a-f]{128}$/);
    expect(() => mixMaster(new Uint8Array(8), new Uint8Array(64))).toThrow();
  });
  it('names are printable and short', () => {
    expect(cleanName('  alice <script>\n ')).toBe('alice script');
    expect(cleanName('x'.repeat(100))).toHaveLength(60);
  });
  it('public statement lists both hashes', () => {
    const a: Attestation = {
      schema: 'omega-ceremony-contribution/v1', ceremony: 'C', dryRun: false, slot: 2, participant: 'alice', statement: 'on my laptop', method: 'browser',
      tools: { snarkjs: '0.7.6', threads: 4 }, createdAt: 'now', entropy: { csprngBytesPerCircuit: 128, keyboardKeys: 10 },
      circuits: [{ id: 'withdraw_main', input: { file: 'a', sha256: 'b' }, output: { file: 'c', sha256: 'd', bytes: 1 }, contributionHash: h('a'), ms: 1 }],
      browserVerify: null,
    };
    expect(publicStatement(a)).toContain('participant #2 ("alice")');
    expect(publicStatement(a)).toContain('aaaaaaaa aaaaaaaa');
    expect(publicStatement(a)).toContain('on my laptop');
    expect(publicStatement(a)).toContain('mixed with 10 of my own keystrokes');
    expect(publicStatement({ ...a, entropy: { ...a.entropy, keyboardKeys: 0 } })).not.toContain('keystrokes');
  });
});

describe('ffjavascript thread file served from this origin', () => {
  it('is byte-identical to the threadSource inside the bundled ffjavascript', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const src = readFileSync(`${root}node_modules/ffjavascript/build/browser.esm.js`, 'utf8');
    const m = /const threadSource = stringToBase64\(("(?:[^"\\]|\\.)*") \+ ("(?:[^"\\]|\\.)*") \+ ("(?:[^"\\]|\\.)*")\);/.exec(src);
    expect(m).not.toBeNull();
    const code = JSON.parse(m![1]!) + JSON.parse(m![2]!) + JSON.parse(m![3]!);
    const served = readFileSync(`${root}public/ceremony/ff-thread-0.2.63.js`, 'utf8');
    expect(served.split('\n').filter((l) => !l.startsWith('// ')).join('\n')).toBe(code + '\n');
    expect(JSON.parse(readFileSync(`${root}node_modules/ffjavascript/package.json`, 'utf8')).version).toBe('0.2.63');
  });
});
