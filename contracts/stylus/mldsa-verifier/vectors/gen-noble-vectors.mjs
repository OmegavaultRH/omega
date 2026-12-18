// Generates cross-implementation ML-DSA-65 vectors with @noble/post-quantum (JS) so the Rust
// verifier (fips204 crate) can be checked against an independent implementation.
// TEST KEYS ONLY: seeds are derived from public strings. Never use these keys for anything real.
//
// Run from repo root:  node contracts/stylus/mldsa-verifier/vectors/gen-noble-vectors.mjs
import { createHash } from 'node:crypto';
import { writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../../../../package.json'));
const pqPath = require.resolve('@noble/post-quantum/ml-dsa.js');
const { ml_dsa44, ml_dsa65, ml_dsa87 } = await import(pqPath);
const pqVersion = JSON.parse(readFileSync(join(dirname(pqPath), 'package.json'), 'utf8')).version;

const OMEGA_CTX = new TextEncoder().encode('OMEGA/PQVAULT/v1');
const MAX_MESSAGE_LEN = 1024;
const sha = (s) => new Uint8Array(createHash('sha256').update(s).digest());
const hex = (b) => Buffer.from(b).toString('hex');
const bytes = (n, tag) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 32) out.set(sha(`${tag}:${i}`).subarray(0, Math.min(32, n - i)), i);
  return out;
};
const flip = (b, i, mask = 0x01) => { const c = Uint8Array.from(b); c[i] ^= mask; return c; };

const keys = [0, 1, 2, 3].map((i) => ml_dsa65.keygen(sha(`OMEGA-mldsa65-TEST-ONLY-seed-${i}`)));
const sign = (msg, k, opts = {}) =>
  ml_dsa65.sign(msg, keys[k].secretKey, { context: OMEGA_CTX, extraEntropy: false, ...opts });

const vectors = [];
const add = (id, note, pk, msg, sig, expected, ctx = OMEGA_CTX) => {
  // Cross-check with noble itself, except where lengths are invalid for ML-DSA-65 (noble throws).
  let noble = null;
  try { noble = ml_dsa65.verify(sig, msg, pk, { context: ctx }); } catch { noble = false; }
  if (msg.length > MAX_MESSAGE_LEN) noble = false; // OMEGA wrapper bound, not part of FIPS 204
  if (noble !== expected) throw new Error(`noble disagrees on ${id}: noble=${noble} expected=${expected}`);
  vectors.push({ id, note, expected, pk: hex(pk), msg: hex(msg), sig: hex(sig), ctx: hex(ctx) });
};

const d0 = sha('omega vault digest 0');
const s0 = sign(d0, 0);
add('valid-digest32-k0', 'deterministic sign over a 32-byte digest', keys[0].publicKey, d0, s0, true);
add('valid-empty-msg-k0', 'empty message', keys[0].publicKey, new Uint8Array(0), sign(new Uint8Array(0), 0), true);
const m1024 = bytes(1024, 'm1024');
add('valid-1024-k1', 'message at MAX_MESSAGE_LEN', keys[1].publicKey, m1024, sign(m1024, 1), true);
const d2 = sha('omega vault digest 2');
add('valid-hedged-k2', 'hedged (randomized) signing, fixed entropy', keys[2].publicKey, d2,
  sign(d2, 2, { extraEntropy: sha('entropy-2') }), true);
const d3 = sha('omega vault digest 3');
const s3 = sign(d3, 3);
add('valid-digest32-k3', 'second independent key', keys[3].publicKey, d3, s3, true);

// Negative vectors.
for (const [i, part] of [[0, 'c~ (challenge hash)'], [48, 'z start'], [100, 'z'], [2000, 'z'], [3309 - 56, 'hint indices'], [3308, 'hint counts']]) {
  add(`neg-bitflip-sig-${i}`, `bit flip in signature byte ${i} (${part})`, keys[0].publicKey, d0, flip(s0, i), false);
}
add('neg-sig-truncated', 'signature truncated by one byte', keys[0].publicKey, d0, s0.subarray(0, 3308), false);
add('neg-sig-extended', 'signature with one trailing zero byte', keys[0].publicKey, d0, Uint8Array.from([...s0, 0]), false);
add('neg-sig-empty', 'empty signature', keys[0].publicKey, d0, new Uint8Array(0), false);
add('neg-sig-zero', 'all-zero signature', keys[0].publicKey, d0, new Uint8Array(3309), false);
add('neg-sig-ff', 'all-0xff signature', keys[0].publicKey, d0, new Uint8Array(3309).fill(0xff), false);
add('neg-pk-truncated', 'public key truncated by one byte', keys[0].publicKey.subarray(0, 1951), d0, s0, false);
add('neg-pk-extended', 'public key with one trailing byte', Uint8Array.from([...keys[0].publicKey, 0]), d0, s0, false);
add('neg-pk-bitflip-rho', 'bit flip in rho (pk byte 0)', flip(keys[0].publicKey, 0), d0, s0, false);
add('neg-pk-bitflip-t1', 'bit flip in t1 (pk byte 1000)', flip(keys[0].publicKey, 1000), d0, s0, false);
add('neg-wrong-key', 'valid signature checked against another key', keys[1].publicKey, d0, s0, false);
add('neg-wrong-msg', 'one bit of the digest flipped', keys[0].publicKey, flip(d0, 31), s0, false);
add('neg-msg-truncated', 'digest truncated to 31 bytes', keys[0].publicKey, d0.subarray(0, 31), s0, false);
const sEmptyCtx = ml_dsa65.sign(d0, keys[0].secretKey, { extraEntropy: false });
add('neg-empty-ctx-sig', 'signature made with empty ctx must fail under OMEGA ctx', keys[0].publicKey, d0, sEmptyCtx, false);
add('neg-other-ctx-sig', 'signature made with ctx "OMEGA/PQVAULT/v2"', keys[0].publicKey, d0,
  ml_dsa65.sign(d0, keys[0].secretKey, { extraEntropy: false, context: new TextEncoder().encode('OMEGA/PQVAULT/v2') }), false);
const m1025 = bytes(1025, 'm1025');
add('neg-msg-too-long', 'valid FIPS 204 signature over 1025 bytes; OMEGA bound rejects', keys[1].publicKey, m1025, sign(m1025, 1), false);
{ // hint count for polynomial 0 set above omega (55): malformed hint encoding
  const s = Uint8Array.from(s0); s[3309 - 6] = 0xff;
  add('neg-hint-count-overflow', 'hint count byte > omega', keys[0].publicKey, d0, s, false);
}
{
  const k44 = ml_dsa44.keygen(sha('OMEGA-mldsa44-TEST-ONLY'));
  add('neg-mldsa44', 'ML-DSA-44 key+signature (wrong parameter set)', k44.publicKey, d0,
    ml_dsa44.sign(d0, k44.secretKey, { context: OMEGA_CTX, extraEntropy: false }), false);
  const k87 = ml_dsa87.keygen(sha('OMEGA-mldsa87-TEST-ONLY'));
  add('neg-mldsa87', 'ML-DSA-87 key+signature (wrong parameter set)', k87.publicKey, d0,
    ml_dsa87.sign(d0, k87.secretKey, { context: OMEGA_CTX, extraEntropy: false }), false);
}

// Deterministic cross-implementation equality data: same seed must give the same public key,
// and deterministic signing (rnd = 32 zero bytes) must give byte-identical signatures in any
// conforming implementation (FIPS 204 Algorithms 6 and 7).
const keyData = [0, 1, 2, 3].map((i) => ({
  seed: hex(sha(`OMEGA-mldsa65-TEST-ONLY-seed-${i}`)),
  pk: hex(keys[i].publicKey),
  msg: hex(sha(`omega vault digest det ${i}`)),
  detSig: hex(sign(sha(`omega vault digest det ${i}`), i)),
}));

const out = {
  description: 'OMEGA ML-DSA-65 cross-implementation vectors. TEST KEYS ONLY (seeds derived from public strings).',
  generator: `@noble/post-quantum ${pqVersion} (ml_dsa65, pure/external interface)`,
  parameterSet: 'ML-DSA-65',
  omegaContextHex: hex(OMEGA_CTX),
  maxMessageLen: MAX_MESSAGE_LEN,
  keys: keyData,
  vectors,
};
writeFileSync(join(here, 'noble-mldsa65.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${vectors.length} vectors (${vectors.filter((v) => v.expected).length} valid)`);
