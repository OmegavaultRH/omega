// Generates the real ML-DSA-65 fixture for OmegaVaultFactoryStaged (test/vault/OmegaVaultFactoryStaged.t.sol) with
// @noble/post-quantum 0.8.0 (repo-root node_modules). TEST KEYS ONLY: seeds are derived from public strings. Never use
// these keys for anything real.
//
// The predicted vault address (CREATE2 from the factory, the OmegaVault init code from out/), the creator-bound
// challengeHash and the OmegaKeyPossession digests are computed here independently; the Foundry test checks that the
// factory agrees. The init code depends on the compiled OmegaVault: after any change to its bytecode, rebuild
// (forge build) and rerun this script.
//
// Run from the repo root:  node contracts/test/vault/scripts/gen-staged-fixture.mjs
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
const unhex = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const utf8 = (s) => new TextEncoder().encode(s);
const kec = (b) => keccak_256(b);
const cat = (...xs) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) { out.set(x, o); o += x.length; }
  return out;
};
const word = (v) => {
  if (v instanceof Uint8Array) { if (v.length !== 32) throw new Error('bytes32'); return v; }
  const out = new Uint8Array(32);
  let x = BigInt(v);
  for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
};
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');

// Fixed scenario (TEST ONLY). The test places the verifier and the factory at these addresses (deployCodeTo).
const chainId = 8453n;
const verifier = 0x000000000000000000000000000000005eed0001n;
const factory = 0x000000000000000000000000000000005eed0002n;
const creator = 0x000000000000000000000000000000000000c0den;
const other = 0x00000000000000000000000000000000000ba0ddn; // another account (an attacker copying proofs)
const recoveryDelay = 7n * 86400n;
const userSalt = word(BigInt(hex(utf8('staged-salt'.padEnd(32, '\0')))));
const challenge = kec(utf8('OMEGA-staged-challenge-TEST-ONLY'));
const device = ml_dsa65.keygen(sha('OMEGA-staged-device-TEST-ONLY'));
const recovery = ml_dsa65.keygen(sha('OMEGA-staged-recovery-TEST-ONLY'));
const deviceKeyHash = kec(device.publicKey);
const recoveryKeyHash = kec(recovery.publicKey);

// CREATE2 exactly as OmegaVaultFactory / OmegaVaultFactoryStaged.
const art = JSON.parse(readFileSync(join(here, '../../../out/OmegaVault.sol/OmegaVault.json'), 'utf8'));
const creationCode = unhex(art.bytecode.object);
const initCode = cat(creationCode, word(verifier), deviceKeyHash, recoveryKeyHash, word(recoveryDelay));
const salt = kec(cat(deviceKeyHash, recoveryKeyHash, word(recoveryDelay), userSalt));
const vault = hex(kec(cat(Uint8Array.from([0xff]), unhex(addr(factory)), salt, kec(initCode))).slice(12));

const DOMAIN_TYPEHASH = kec(utf8('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
const POSSESSION_TYPEHASH = kec(utf8('OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)'));
const STAGED_TYPEHASH = kec(utf8('OmegaStagedVaultCreation(address creator,bytes32 challenge)'));
const domainSeparator = kec(cat(word(DOMAIN_TYPEHASH), word(kec(utf8('OMEGA PQ Vault'))), word(kec(utf8('1'))), word(chainId), word(BigInt(vault))));
const stagedChallengeHash = (who) => kec(cat(word(STAGED_TYPEHASH), word(who), challenge));
const possession = (role, kh, ch) => kec(cat(Uint8Array.from([0x19, 0x01]), domainSeparator, kec(cat(word(POSSESSION_TYPEHASH), word(role), kh, ch))));
const sign = (key, digest) => {
  const sig = ml_dsa65.sign(digest, key.secretKey, { context: OMEGA_CTX, extraEntropy: false });
  if (!ml_dsa65.verify(sig, digest, key.publicKey, { context: OMEGA_CTX })) throw new Error('self-check failed');
  return hex(sig);
};

const dDev = possession(1n, deviceKeyHash, stagedChallengeHash(creator));
const dRec = possession(2n, recoveryKeyHash, stagedChallengeHash(creator));
const dDevOther = possession(1n, deviceKeyHash, stagedChallengeHash(other));
const out = {
  description: 'OmegaVaultFactoryStaged fixture: real ML-DSA-65 (FIPS 204, pure, ctx OMEGA/PQVAULT/v1) possession proofs over creator-bound OmegaKeyPossession digests. TEST KEYS ONLY.',
  generator: `@noble/post-quantum ${pqVersion} ml_dsa65 (deterministic signing), keccak from @noble/hashes`,
  chainId: Number(chainId),
  verifier: addr(verifier),
  factory: addr(factory),
  creator: addr(creator),
  other: addr(other),
  vaultInitCodeHash: hex(kec(initCode)),
  vaultCreationCodeHash: hex(kec(creationCode)),
  vault,
  devicePk: hex(device.publicKey),
  recoveryPk: hex(recovery.publicKey),
  deviceKeyHash: hex(deviceKeyHash),
  recoveryKeyHash: hex(recoveryKeyHash),
  challenge: hex(challenge),
  recoveryDelay: Number(recoveryDelay),
  userSalt: hex(userSalt),
  stagedChallengeHash: hex(stagedChallengeHash(creator)),
  deviceDigest: hex(dDev),
  recoveryDigest: hex(dRec),
  deviceSig: sign(device, dDev),
  recoverySig: sign(recovery, dRec),
  deviceSigForOther: sign(device, dDevOther), // the same proof, made for `other` as the creator
};
const dst = join(here, '..', 'vectors', 'staged-factory-fixture.json');
writeFileSync(dst, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${dst} (vault ${vault})`);
