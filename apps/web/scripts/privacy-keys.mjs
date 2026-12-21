#!/usr/bin/env node
// Publishes the privacy-pool proving files for in-browser proving (apps/web/src/privacy/keys.ts) from the circuits
// build directory (contracts/circuits/build, written by contracts/circuits/scripts/build.sh):
//
//   node apps/web/scripts/privacy-keys.mjs [<circuits build dir>] [--out apps/web/public/privacy/keys] [--chain 4663] [--json]
//
// The keys are PLONK keys made by `snarkjs plonk setup` over the public Hermez Powers of Tau
// (powersOfTau28_hez_final_15.ptau): a universal setup, no ceremony, no setup secret, and the same bytes on every
// rebuild. Reads, per circuit (withdraw_main, withdraw_pq_main, ragequit_main):
//   <circuit>.zkey, <circuit>.vkey.json, <circuit>_js/<circuit>.wasm
// checks every verification key (protocol plonk, curve bn128, public signal count), checks the ptau's blake2b against
// the value published in the snarkjs README when the ptau is present (<dir>/ptau/), and copies the files to --out
// under content-addressed names (<circuit>.<sha256[0..16]>.<ext>), next to manifest.json:
//   { format: "omega-privacy-keys/v2", chainId, setup: { kind: "plonk-universal", ptau, ptauBlake2b }, circuits: { <id>: { wasm, zkey, vkey } } }
// where every file entry is { file, sha256, bytes }. Prints the manifest's own sha256: the web build pins it with
//   VITE_PRIVACY_KEYS_SHA256=<that value>
// and the app refuses any manifest (and any file) whose sha256 differs. Without the pin, private actions stay off.
// --chain 4663 (default) writes manifest.json. Any other chain writes manifest.<chainId>.json next to it (the same key
// files, a manifest bound to that chain), pinned with VITE_PRIVACY_KEYS_SHA256_<chainId> (web: Base, 8453).
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CIRCUITS = ['withdraw_main', 'withdraw_pq_main', 'ragequit_main'];
const N_PUBLIC = { withdraw_main: 6, withdraw_pq_main: 7, ragequit_main: 5 };
const PTAU = 'powersOfTau28_hez_final_15.ptau';
// blake2b-512 of powersOfTau28_hez_final_15.ptau as published in the snarkjs README.
const PTAU_BLAKE2B = '982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e';

const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const dir = path.resolve(args.find((a, i) => !a.startsWith('--') && !['--out', '--chain'].includes(args[i - 1])) ?? fileURLToPath(new URL('../../../contracts/circuits/build', import.meta.url)));
const out = path.resolve(opt('--out') ?? fileURLToPath(new URL('../public/privacy/keys', import.meta.url)));
const chainId = Number(opt('--chain') ?? 4663);
const json = args.includes('--json');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const fail = (m) => {
  console.error(`privacy-keys: ${m}`);
  process.exit(1);
};

const ptauPath = path.join(dir, 'ptau', PTAU);
if (existsSync(ptauPath)) {
  const got = createHash('blake2b512').update(readFileSync(ptauPath)).digest('hex');
  if (got !== PTAU_BLAKE2B) fail(`${ptauPath}: blake2b ${got} is not the published Hermez value`);
}

mkdirSync(out, { recursive: true });
const circuits = {};
for (const id of CIRCUITS) {
  const src = {
    wasm: path.join(dir, `${id}_js`, `${id}.wasm`),
    zkey: path.join(dir, `${id}.zkey`),
    vkey: path.join(dir, `${id}.vkey.json`),
  };
  const entry = {};
  for (const [kind, p] of Object.entries(src)) {
    if (!existsSync(p)) fail(`${p} not found (run contracts/circuits/scripts/build.sh)`);
    const bytes = readFileSync(p);
    const h = sha256(bytes);
    if (kind === 'vkey') {
      const v = JSON.parse(bytes.toString('utf8'));
      if (v.protocol !== 'plonk' || v.curve !== 'bn128' || v.nPublic !== N_PUBLIC[id]) fail(`${p}: expected a plonk bn128 key with ${N_PUBLIC[id]} public signals`);
    }
    if (kind === 'zkey' && bytes.subarray(0, 4).toString('latin1') !== 'zkey') fail(`${p}: not a zkey file`);
    const ext = kind === 'vkey' ? 'vkey.json' : kind;
    const file = `${id}.${h.slice(0, 16)}.${ext}`;
    copyFileSync(p, path.join(out, file));
    entry[kind] = { file, sha256: h, bytes: bytes.length };
  }
  circuits[id] = entry;
}
const manifest = {
  format: 'omega-privacy-keys/v2',
  chainId,
  setup: { kind: 'plonk-universal', ptau: PTAU, ptauBlake2b: PTAU_BLAKE2B },
  circuits,
};
const text = `${JSON.stringify(manifest, null, 2)}\n`;
const manifestName = chainId === 4663 ? 'manifest.json' : `manifest.${chainId}.json`;
writeFileSync(path.join(out, manifestName), text);
const manifestSha256 = sha256(Buffer.from(text, 'utf8'));
if (json) {
  console.log(JSON.stringify({ out, manifest: manifestName, manifestSha256, files: Object.values(circuits).flatMap((c) => Object.values(c).map((f) => f.file)) }));
} else {
  console.log(`wrote ${out}/${manifestName} and ${CIRCUITS.length * 3} files (PLONK, universal setup ${PTAU})`);
  console.log(`build the app with VITE_PRIVACY_KEYS_SHA256${chainId === 4663 ? '' : `_${chainId}`}=${manifestSha256}`);
}
