// Generates a real ML-DSA-65 end-to-end fixture for OmegaVault + MLDSA65Verifier with
// @noble/post-quantum 0.8.0 (repo-root node_modules). TEST KEYS ONLY: seeds are derived from public
// strings. Never use these keys for anything real.
//
// The EIP-712 digests are computed here independently (keccak from @noble/hashes, the dependency of
// @noble/post-quantum) and the Foundry test checks that OmegaVault.actionDigest() agrees.
//
// Run from the repo root:  node contracts/test/vault/scripts/gen-e2e-fixture.mjs
import { createHash } from 'node:crypto';
import { writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const rootRequire = createRequire(join(here, '../../../../package.json'));
const pqPath = rootRequire.resolve('@noble/post-quantum/ml-dsa.js');
const { ml_dsa65 } = await import(pqPath);
const pqVersion = JSON.parse(readFileSync(join(dirname(pqPath), 'package.json'), 'utf8')).version;
if (pqVersion !== '0.8.0') throw new Error(`expected @noble/post-quantum 0.8.0, found ${pqVersion}`);
const pqRequire = createRequire(pqPath);
const { keccak_256 } = await import(pqRequire.resolve('@noble/hashes/sha3.js'));

const OMEGA_CTX = new TextEncoder().encode('OMEGA/PQVAULT/v1');
const sha = (s) => new Uint8Array(createHash('sha256').update(s).digest());
const hex = (b) => '0x' + Buffer.from(b).toString('hex');
const utf8 = (s) => new TextEncoder().encode(s);
const kec = (b) => keccak_256(b);
const cat = (...xs) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) { out.set(x, o); o += x.length; }
  return out;
};
const word = (v) => { // uint256 / address / bytes32 -> 32-byte big-endian word
  if (v instanceof Uint8Array) { if (v.length !== 32) throw new Error('bytes32'); return v; }
  const out = new Uint8Array(32);
  let x = BigInt(v);
  for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
};

// Fixed scenario (TEST ONLY).
const chainId = 46630n;
const vault = 0x0000000000000000000000000000000000e2e001n; // test places the vault here (deployCodeTo)
const recipient = 0x000000000000000000000000000000000000a11cn;
const now = 1_800_000_000n;
const expiry = now + 3600n;
const device = ml_dsa65.keygen(sha('OMEGA-e2e-device-TEST-ONLY'));
const recovery = ml_dsa65.keygen(sha('OMEGA-e2e-recovery-TEST-ONLY'));
const deviceKeyHash = kec(device.publicKey);
const recoveryKeyHash = kec(recovery.publicKey);

const DOMAIN_TYPEHASH = kec(utf8('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
const ACTION_TYPEHASH = kec(utf8(
  'OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,uint256 nonce,uint64 expiry)',
));
const domainSeparator = kec(cat(word(DOMAIN_TYPEHASH), word(kec(utf8('OMEGA PQ Vault'))), word(kec(utf8('1'))), word(chainId), word(vault)));
const zero32 = new Uint8Array(32);

const actions = [];
for (const [nonce, amount] of [[0n, 1_000000000000000000n], [1n, 250000000000000000n]]) {
  const structHash = kec(cat(
    word(ACTION_TYPEHASH), word(1n /* TRANSFER */), word(deviceKeyHash), word(0n /* native */), word(amount),
    word(recipient), word(0n), word(zero32), word(zero32), word(0n /* maxFee */), word(0n), word(nonce), word(expiry),
  ));
  const digest = kec(cat(Uint8Array.from([0x19, 0x01]), domainSeparator, structHash));
  const sig = ml_dsa65.sign(digest, device.secretKey, { context: OMEGA_CTX, extraEntropy: false });
  if (!ml_dsa65.verify(sig, digest, device.publicKey, { context: OMEGA_CTX })) throw new Error('self-check failed');
  actions.push({ amount: amount.toString(), digest: hex(digest), nonce: Number(nonce), sig: hex(sig) });
}

const out = {
  description: 'OMEGA vault end-to-end fixture: real ML-DSA-65 (FIPS 204, pure, ctx OMEGA/PQVAULT/v1) signatures over EIP-712 action digests. TEST KEYS ONLY.',
  generator: `@noble/post-quantum ${pqVersion} ml_dsa65 (deterministic signing), keccak from @noble/hashes`,
  actions,
  chainId: Number(chainId),
  devicePk: hex(device.publicKey),
  deviceKeyHash: hex(deviceKeyHash),
  domainSeparator: hex(domainSeparator),
  expiry: Number(expiry),
  now: Number(now),
  recipient: '0x' + recipient.toString(16).padStart(40, '0'),
  recoveryKeyHash: hex(recoveryKeyHash),
  vault: '0x' + vault.toString(16).padStart(40, '0'),
};
const dst = join(here, '..', 'vectors', 'e2e-vault-fixture.json');
writeFileSync(dst, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${dst} (${actions.length} signed actions)`);
