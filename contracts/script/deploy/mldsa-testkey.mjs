// TEST KEYS ONLY. ML-DSA-65 keys derived from PUBLIC seed strings, used by the fork dry run
// (test/fork/MainnetDeployDryRun.t.sol, via vm.ffi) to create a vault through the deployed factory.
// Anyone can re-derive these keys: never use them for anything real.
//
//   node script/deploy/mldsa-testkey.mjs pk   <label>            -> 0x<1952-byte public key>
//   node script/deploy/mldsa-testkey.mjs sign <label> <0xdigest> -> 0x<3309-byte signature over the 32-byte digest>
//   node script/deploy/mldsa-testkey.mjs signmsg <label> <0xmsg>  -> 0x<signature over an arbitrary message <= 1024 B>
//     (QuantumAuthPrivacyPool spend authorizations sign the pool's abi-encoded message, not a 32-byte digest)
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const rootRequire = createRequire(join(here, '../../../package.json'));
const { ml_dsa65 } = await import(rootRequire.resolve('@noble/post-quantum/ml-dsa.js'));

const [cmd, label, digestHex] = process.argv.slice(2);
if (!label) throw new Error('usage: pk|sign <label> [digest]');
const seed = new Uint8Array(createHash('sha256').update(`OMEGA-fork-dryrun-${label}-TEST-ONLY`).digest());
const key = ml_dsa65.keygen(seed);
const hex = (b) => '0x' + Buffer.from(b).toString('hex');

if (cmd === 'pk') {
  process.stdout.write(hex(key.publicKey));
} else if (cmd === 'sign') {
  const digest = Uint8Array.from(Buffer.from(digestHex.replace(/^0x/, ''), 'hex'));
  if (digest.length !== 32) throw new Error('digest must be 32 bytes');
  const ctx = new TextEncoder().encode('OMEGA/PQVAULT/v1');
  const sig = ml_dsa65.sign(digest, key.secretKey, { context: ctx, extraEntropy: false });
  if (!ml_dsa65.verify(sig, digest, key.publicKey, { context: ctx })) throw new Error('self-check failed');
  process.stdout.write(hex(sig));
} else if (cmd === 'signmsg') {
  const msg = Uint8Array.from(Buffer.from(digestHex.replace(/^0x/, ''), 'hex'));
  if (msg.length > 1024) throw new Error('message longer than the verifier bound (1024 bytes)');
  const ctx = new TextEncoder().encode('OMEGA/PQVAULT/v1');
  const sig = ml_dsa65.sign(msg, key.secretKey, { context: ctx, extraEntropy: false });
  if (!ml_dsa65.verify(sig, msg, key.publicKey, { context: ctx })) throw new Error('self-check failed');
  process.stdout.write(hex(sig));
} else {
  throw new Error(`unknown command ${cmd}`);
}
