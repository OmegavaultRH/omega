// Red-team differential corpus for the pure-Solidity ML-DSA-65 verifier (MLDSA65.sol).
//
// Every record is a fresh ML-DSA-65 key pair (random seed), a random message and a random FIPS 204
// context, signed by @noble/post-quantum 0.8.0 with hedged randomness, plus single-bit / length
// mutations of pk, sig, msg and ctx. For every mutation the generator records noble's own verdict,
// so the Foundry test (RedTeamMLDSADiff.t.sol) is a true differential: Solidity verdict == noble verdict.
//
// It also writes degenerate-key PoCs (t1 = 0 and t1 = 1023 public keys, for which the secret key can
// be computed from the public key alone, so ANYONE can sign).
//
// All randomness comes from a seeded SHAKE256 stream: the corpus is reproducible. TEST KEYS ONLY.
//
// Usage (repo root):
//   node contracts/test/vault/redteam/scripts/gen-mldsa-diff.mjs                    # 256 records (committed)
//   node contracts/test/vault/redteam/scripts/gen-mldsa-diff.mjs 4096 large        # -> contracts/cache/redteam-mldsa-diff-large-{0..15}.bin
//
// Binary format (all integers big-endian):
//   "OMDF" | u8 version=1 | u32 count | records...
//   record: pk[1952] | sig[3309] | u8 ctxLen | ctx | u16 msgLen | msg | u8 nMut | nMut * (u8 field | u16 pos | u8 nobleOk)
//   field: 0 = flip bit `pos` of pk, 1 = flip bit of sig, 2 = flip bit of msg, 3 = flip bit of ctx,
//          4 = append one 0x00 byte to msg (pos = 0), 5 = append one 0x00 byte to ctx (pos = 0)
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const rootRequire = createRequire(join(here, '../../../../../package.json'));
const pqPath = rootRequire.resolve('@noble/post-quantum/ml-dsa.js');
const { ml_dsa65 } = await import(pqPath);
const pqVersion = JSON.parse(readFileSync(join(dirname(pqPath), 'package.json'), 'utf8')).version;
if (pqVersion !== '0.8.0') throw new Error(`expected @noble/post-quantum 0.8.0, found ${pqVersion}`);
const pqRequire = createRequire(pqPath);
const { shake256, keccak_256 } = await import(pqRequire.resolve('@noble/hashes/sha3.js'));

const N = Number(process.argv[2] ?? 256);
const mode = process.argv[3] ?? 'committed';
const enc = new TextEncoder();
const OMEGA_CTX = enc.encode('OMEGA/PQVAULT/v1');

// ---- deterministic randomness
let ctr = 0;
const seedTag = `OMEGA-redteam-mldsa-diff-v1-${mode}`;
let pool = new Uint8Array(0);
let pp = 0;
function rnd(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (pp === pool.length) {
      pool = shake256(enc.encode(`${seedTag}/${ctr++}`), { dkLen: 4096 });
      pp = 0;
    }
    out[i] = pool[pp++];
  }
  return out;
}
const rint = (m) => { const b = rnd(4); return (((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) % m; };

const SPECIAL_MSG = [0, 1, 31, 32, 33, 135, 136, 137, 271, 272, 1023, 1024];
function pickMsgLen(i) {
  if (i < SPECIAL_MSG.length) return SPECIAL_MSG[i];
  const r = rint(10);
  if (r === 0) return 32; // vault-shaped digest
  if (r === 1) return 1025 + rint(3000); // long: exercises the post-ExpandA background SHAKE path (harness only)
  return rint(1025);
}
function pickCtx(i) {
  const r = i % 7;
  if (r === 0) return OMEGA_CTX;
  if (r === 1) return new Uint8Array(0);
  if (r === 2) return rnd(255);
  if (r === 3) return rnd(1);
  return rnd(rint(256));
}
const flip = (b, pos) => { const c = b.slice(); c[pos >> 3] ^= 1 << (pos & 7); return c; };
const app0 = (b) => { const c = new Uint8Array(b.length + 1); c.set(b); return c; };
const ok = (sig, msg, pk, ctx) => { try { return ml_dsa65.verify(sig, msg, pk, { context: ctx }); } catch { return false; } };

const chunks = [];
const u8 = (v) => chunks.push(Uint8Array.of(v));
const u16 = (v) => chunks.push(Uint8Array.of(v >> 8, v & 255));
const u32 = (v) => chunks.push(Uint8Array.of(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255));
const records = []; // one Uint8Array per record

let mutCount = 0;
let mutAccepted = 0;
for (let i = 0; i < N; i++) {
  chunks.length = 0;
  const { publicKey: pk, secretKey: sk } = ml_dsa65.keygen(rnd(32));
  const msg = rnd(pickMsgLen(i));
  const ctx = pickCtx(i);
  const sig = ml_dsa65.sign(msg, sk, { context: ctx, extraEntropy: rnd(32) });
  if (!ok(sig, msg, pk, ctx)) throw new Error('self-check failed');
  const muts = [];
  muts.push([0, rint(1952 * 8)]);
  muts.push([1, rint(3309 * 8)]);
  // Extra signature flips targeted at each region: c~ (0..47), z (48..3247), hints (3248..3308).
  muts.push([1, rint(48 * 8)]);
  muts.push([1, (48 + rint(3200)) * 8 + rint(8)]);
  muts.push([1, (3248 + rint(61)) * 8 + rint(8)]);
  muts.push([0, rint(32 * 8)]); // rho
  if (msg.length > 0) muts.push([2, rint(msg.length * 8)]);
  if (ctx.length > 0) muts.push([3, rint(ctx.length * 8)]);
  if (msg.length < 65535) muts.push([4, 0]);
  if (ctx.length < 255) muts.push([5, 0]);
  chunks.push(pk, sig);
  u8(ctx.length); chunks.push(ctx);
  u16(msg.length); chunks.push(msg);
  u8(muts.length);
  for (const [f, pos] of muts) {
    let v;
    if (f === 0) v = ok(sig, msg, flip(pk, pos), ctx);
    else if (f === 1) v = ok(flip(sig, pos), msg, pk, ctx);
    else if (f === 2) v = ok(sig, flip(msg, pos), pk, ctx);
    else if (f === 3) v = ok(sig, msg, pk, flip(ctx, pos));
    else if (f === 4) v = ok(sig, app0(msg), pk, ctx);
    else v = ok(sig, msg, pk, app0(ctx));
    mutCount++;
    if (v) mutAccepted++;
    u8(f); u16(pos); u8(v ? 1 : 0);
  }
  const len = chunks.reduce((n, c) => n + c.length, 0);
  const rec = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { rec.set(c, o); o += c.length; }
  records.push(rec);
  if ((i + 1) % 256 === 0) console.error(`${i + 1}/${N}`);
}
// Files of at most 256 records each (an EVM test reads one file into memory).
function fileOf(recs) {
  const head = Uint8Array.of(0x4f, 0x4d, 0x44, 0x46, 1, recs.length >>> 24, (recs.length >> 16) & 255, (recs.length >> 8) & 255, recs.length & 255);
  const out = new Uint8Array(head.length + recs.reduce((n, r) => n + r.length, 0));
  out.set(head, 0);
  let o = head.length;
  for (const r of recs) { out.set(r, o); o += r.length; }
  return out;
}
let bytes = 0;
const files = [];
for (let f = 0; f * 256 < N; f++) {
  const dst = mode === 'large'
    ? join(here, `../../../../cache/redteam-mldsa-diff-large-${f}.bin`)
    : join(here, '../vectors/mldsa65-diff.bin');
  if (mode !== 'large' && f > 0) throw new Error('committed corpus must have <= 256 records');
  const out = fileOf(records.slice(f * 256, (f + 1) * 256));
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, out);
  bytes += out.length;
  files.push(dst);
}
console.log(`wrote ${files.length} file(s) (${files[0]} ...): ${N} valid records, ${mutCount} mutations (${mutAccepted} accepted by noble), ${bytes} bytes`);

// ---- degenerate public keys: the secret key is derivable from the public key, so anyone can sign.
if (mode === 'committed') {
  const hex = (b) => '0x' + Buffer.from(b).toString('hex');
  // sk = rho | K | tr | s1 (eta=4 nibbles) | s2 | t0 (13-bit, 2^12 - t0)
  function degenerateKey(rho, t1coef, s2coef) {
    const pk = new Uint8Array(1952);
    pk.set(rho, 0);
    let bit = 0;
    for (let i = 0; i < 6 * 256; i++) for (let b = 0; b < 10; b++, bit++) if ((t1coef >> b) & 1) pk[32 + (bit >> 3)] |= 1 << (bit & 7);
    const sk = new Uint8Array(4032);
    sk.set(rho, 0);
    sk.set(new Uint8Array(32).fill(0x5a), 32); // K: any value
    sk.set(shake256(pk, { dkLen: 64 }), 64);
    sk.fill(0x44, 128, 128 + 640); // s1 = 0
    const n2 = (4 - s2coef) & 15;
    sk.fill(n2 | (n2 << 4), 128 + 640, 128 + 640 + 768); // s2 = s2coef everywhere
    let off = 128 + 640 + 768; bit = 0;
    for (let i = 0; i < 6 * 256; i++) for (let b = 0; b < 13; b++, bit++) if ((4096 >> b) & 1) sk[off + (bit >> 3)] |= 1 << (bit & 7);
    return { pk, sk };
  }
  // A vault TRANSFER (type 1) of 1 ether to a synthetic attacker address, from a synthetic vault address
  // the Foundry test deploys at (deployCodeTo), chain 46630, nonce 0. EIP-712 per OmegaVaultTypes.sol.
  const cat = (...xs) => { const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of xs) { out.set(x, o); o += x.length; } return out; };
  const word = (v) => { if (v instanceof Uint8Array) return v; const out = new Uint8Array(32); let x = BigInt(v); for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; } return out; };
  const VAULT = 0xde9e0001n, ATTACKER = 0xa77ac4e5n, CHAIN = 46630n, EXPIRY = 1_800_003_600n;
  const domainSep = keccak_256(cat(word(keccak_256(enc.encode('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'))), word(keccak_256(enc.encode('OMEGA PQ Vault'))), word(keccak_256(enc.encode('1'))), word(CHAIN), word(VAULT)));
  const ACTION_TYPEHASH = keccak_256(enc.encode('OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,uint256 nonce,uint64 expiry)'));
  const transferDigest = (kh) => keccak_256(cat(Uint8Array.of(0x19, 0x01), domainSep, keccak_256(cat(
    word(ACTION_TYPEHASH), word(1n), word(kh), word(0n), word(10n ** 18n), word(ATTACKER), word(0n), word(0n), word(0n), word(0n), word(0n), word(0n), word(EXPIRY)))));
  const keys = [
    { name: 't1_all_zero', ...degenerateKey(new Uint8Array(32).fill(7), 0, 0) },
    { name: 't1_all_1023 (t1*2^d = -1 mod q, s2 = -1)', ...degenerateKey(new Uint8Array(32).fill(3), 1023, -1) },
  ].map(({ name, pk, sk }) => {
    const kh = keccak_256(pk);
    const digest = transferDigest(kh);
    const sig = ml_dsa65.sign(digest, sk, { context: OMEGA_CTX, extraEntropy: false });
    if (!ok(sig, digest, pk, OMEGA_CTX)) throw new Error(`forgery self-check failed for ${name}`);
    return { name, pk: hex(pk), keyHash: hex(kh), transferDigest: hex(digest), transferSig: hex(sig) };
  });
  const dj = join(here, '../vectors/degenerate-keys.json');
  writeFileSync(dj, JSON.stringify({ note: 'TEST ONLY. Degenerate ML-DSA-65 public keys whose secret key follows from the public key; signatures produced without any secret by @noble/post-quantum 0.8.0.', vault: '0x' + VAULT.toString(16).padStart(40, '0'), attacker: '0x' + ATTACKER.toString(16).padStart(40, '0'), chainId: Number(CHAIN), expiry: Number(EXPIRY), amountWei: '1000000000000000000', keys }, null, 1) + '\n');
  console.log(`wrote ${dj}`);
}
