#!/usr/bin/env node
// Independent verification of a finished Omega phase-2 ceremony. Anyone can run this. See docs/ceremony.md.
//
//   node ceremony/verify.mjs <ceremony dir> [--rpc URL] [--skip-compile] [--check-installed]
//
// Checks, for every circuit:
//   1. phase-1 ptau blake2b == the hash published in the snarkjs README (ceremony/ptau-manifest.json);
//   2. the circuit compiled from the sources in this checkout gives the r1cs the ceremony used (sha256);
//   3. `snarkjs zkey verify` of the FINAL zkey against that r1cs and ptau: every contribution's proof of knowledge,
//      the chain from the initial key, and the beacon contribution derived from the announced block hash;
//   4. the contribution list inside the zkey equals transcript.json (same hashes, same order, beacon last);
//   5. published vkey and Solidity verifier are exactly what the final zkey exports;
//   6. with --rpc: the beacon block hash equals the real Ethereum mainnet block, mined after the announcement;
//   7. with --check-installed: src/privacy/generated/<Verifier>.sol equals the ceremony's verifier;
//   8. participant receipts kept in attestations/ (browser page or contribute.mjs) match the transcript hashes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  CIRCUITS, CIRCUITS_ROOT, TRANSCRIPT_SCHEMA, manifest, defaultPtauPath, blake2b, sha256, snarkjs,
  verifyZkeyFromR1cs, renderSolidityVerifier, readJson, prettyHash, checkAttestation,
} from "./lib.mjs";

const argv = process.argv.slice(2);
const dir = argv[0] && !argv[0].startsWith("--") ? path.resolve(argv[0]) : null;
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (k) => argv.includes(k);
if (!dir) { console.log("usage: node ceremony/verify.mjs <ceremony dir> [--rpc URL] [--skip-compile] [--check-installed]"); process.exit(1); }

let failures = 0;
const ok = (m) => console.log(`  PASS  ${m}`);
const bad = (m) => { failures++; console.log(`  FAIL  ${m}`); };
const check = (cond, m) => (cond ? ok(m) : bad(m));
const t = readJson(path.join(dir, "transcript.json"));

console.log(`Ceremony: ${t.title}${t.dryRun ? "  [DRY RUN - simulated participants, NOT a trusted setup]" : ""}`);
check(t.schema === TRANSCRIPT_SCHEMA, `transcript schema ${t.schema}`);
check(t.final && t.beacon, "transcript is finalized (beacon applied, final keys exported)");
if (!t.final || !t.beacon) process.exit(1);

// 1. phase 1
console.log("\n[1] phase 1");
const m = manifest();
const ptau = defaultPtauPath();
if (!fs.existsSync(ptau)) { bad(`missing ${ptau}; run node ceremony/fetch-ptau.mjs`); process.exit(1); }
const pb = blake2b(ptau);
check(pb === m.blake2b, `ptau blake2b matches the published hash (${m.hashSource.urls[0]})`);
check(pb === t.phase1.blake2b, "ptau blake2b matches the transcript");

// 2. circuits
console.log("\n[2] circuits");
let r1csDir = path.join(dir, "r1cs");
if (!flag("--skip-compile")) {
  r1csDir = fs.mkdtempSync(path.join(os.tmpdir(), "omega-ceremony-verify-"));
  for (const c of CIRCUITS)
    execFileSync("circom", [path.join(CIRCUITS_ROOT, c.src), "--r1cs", "-o", r1csDir, "-l", path.join(CIRCUITS_ROOT, "node_modules")], { stdio: "ignore" });
  console.log(`  compiled the sources in this checkout into ${r1csDir}`);
}
for (const c of CIRCUITS) {
  const h = sha256(path.join(r1csDir, `${c.id}.r1cs`));
  check(h === t.circuits[c.id].r1csSha256, `${c.id} r1cs sha256 ${h.slice(0, 16)}... matches the transcript`);
}

// 3-5. keys
for (const c of CIRCUITS) {
  console.log(`\n[3-5] ${c.id}`);
  const fz = path.join(dir, t.final[c.id].zkey.file);
  check(blake2b(fz) === t.final[c.id].zkey.blake2b, "final zkey blake2b matches the transcript");
  console.log("  running snarkjs zkey verify (r1cs + ptau + full contribution chain) ...");
  const v = await verifyZkeyFromR1cs(path.join(r1csDir, `${c.id}.r1cs`), ptau, fz);
  check(v.ok, "snarkjs zkey verify: ZKey Ok");
  if (!v.ok) { console.log(v.log.join("\n")); continue; }
  check(v.circuitHash === t.circuits[c.id].circuitHash, "circuit hash matches the transcript");
  const n = t.contributions.length;
  check(v.contributions.length === n + 1, `${v.contributions.length} steps in zkey = ${n} contributions + 1 beacon`);
  for (let i = 0; i < n; i++) {
    const z = v.contributions[i], tr = t.contributions[i];
    check(z && z.type === "contribution" && z.contributionHash === tr.circuits[c.id].contributionHash,
      `#${i + 1} ${tr.name}: hash ${tr.circuits[c.id].contributionHash.slice(0, 16)}... in zkey, same position`);
  }
  const last = v.contributions[n];
  check(last && last.type === "beacon", "last step is the random beacon");
  if (last && last.type === "beacon") {
    check("0x" + last.beaconHash === t.beacon.blockHash, `beacon input = announced block hash ${t.beacon.blockHash}`);
    check(last.iterationsExp === t.beacon.iterationsExp, `beacon iterations 2^${last.iterationsExp}`);
    check(last.contributionHash === t.beacon.circuits[c.id].contributionHash, "beacon contribution hash matches the transcript");
  }
  for (let i = 0; i <= n; i++) {
    const f = path.join(dir, "zkeys", `${c.id}_${String(i).padStart(4, "0")}.zkey`);
    const want = i === 0 ? t.circuits[c.id].initialZkey.blake2b : t.contributions[i - 1].circuits[c.id].blake2b;
    if (fs.existsSync(f)) check(blake2b(f) === want, `intermediate ${path.basename(f)} blake2b matches the transcript`);
  }
  const vk = await snarkjs.zKey.exportVerificationKey(fz);
  const pubVk = readJson(path.join(dir, t.final[c.id].vkey.file));
  check(JSON.stringify(vk) === JSON.stringify(pubVk), "published vkey == vkey exported from the final zkey");
  const solFile = path.join(dir, t.final[c.id].verifier.file);
  const pubSol = fs.readFileSync(solFile, "utf8");
  const header = pubSol.split("\n").filter((l) => l.startsWith("//") && !/^\/\/ (SPDX|GENERATED|Generator|Tools)/.test(l)).map((l) => l.replace(/^\/\/ /, ""));
  const regen = await renderSolidityVerifier(fz, c, header);
  const body = (s) => s.split("\n").filter((l) => !l.startsWith("// ")).join("\n");
  check(body(regen) === body(pubSol), `${c.contract}.sol code == verifier exported from the final zkey`);
  if (flag("--check-installed")) {
    const inst = path.resolve(CIRCUITS_ROOT, "../src/privacy/generated", `${c.contract}.sol`);
    check(fs.existsSync(inst) && sha256(inst) === sha256(solFile), `installed ${path.relative(CIRCUITS_ROOT, inst)} == ceremony verifier`);
  }
}

// 8. receipts
console.log("\n[8] participant receipts");
for (const p of t.contributions) {
  if (!p.receipts?.length) { console.log(`  -     #${p.index} ${p.name}: no receipt kept (optional)`); continue; }
  const found = Object.fromEntries(CIRCUITS.map((c) => [c.id, { contributionHash: p.circuits[c.id].contributionHash, sha256: p.circuits[c.id].sha256 }]));
  for (const r of p.receipts) {
    const f = path.join(dir, r.file);
    if (!fs.existsSync(f)) { bad(`#${p.index} receipt ${r.file} missing`); continue; }
    check(sha256(f) === r.sha256, `#${p.index} receipt ${path.basename(r.file)} sha256 matches the transcript`);
    const att = readJson(f);
    // Older transcripts have no per-file sha256; then only the contribution hashes are compared.
    if (!p.circuits[CIRCUITS[0].id].sha256) for (const c of CIRCUITS) found[c.id].sha256 = att.circuits?.find((x) => x.id === c.id)?.output?.sha256;
    const probs = checkAttestation(att, { slot: p.index, found: att.schema ? found : Object.fromEntries(Object.entries(found).filter(([id]) => att.output?.startsWith(id + "_"))) });
    check(probs.length === 0, `#${p.index} receipt hashes == transcript${probs.length ? ` (${probs.join("; ")})` : ""}`);
  }
}

// 6. beacon on chain
console.log("\n[6] beacon");
console.log(`  announced ${t.beacon.announcedAt}: Ethereum mainnet block ${t.beacon.blockNumber}`);
const url = opt("--rpc");
if (url) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["0x" + t.beacon.blockNumber.toString(16), false] }) });
  const b = (await res.json()).result;
  check(b && b.hash.toLowerCase() === t.beacon.blockHash, `RPC block ${t.beacon.blockNumber} hash == ${t.beacon.blockHash}`);
  if (b) {
    const ts = new Date(parseInt(b.timestamp, 16) * 1000).toISOString();
    check(ts > t.beacon.announcedAt, `block mined ${ts}, after the recorded announcement ${t.beacon.announcedAt}`);
  }
  console.log("  Also confirm the announcement was PUBLIC before that time (a dated post, commit or tweet), not just in this file.");
} else {
  console.log("  SKIP  no --rpc: check the block hash yourself on any explorer (etherscan.io/block/" + t.beacon.blockNumber + ")");
}

console.log(`\nContributors: ${t.contributions.map((p) => `#${p.index} ${p.name}`).join(", ")}`);
console.log("If you trust at least ONE of them (or were one of them), the toxic waste is unknown to everyone.");
console.log(failures ? `\nRESULT: ${failures} check(s) FAILED` : "\nRESULT: all checks passed");
process.exit(failures ? 1 : 0);
