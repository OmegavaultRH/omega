#!/usr/bin/env node
// Groth16 phase-2 ceremony coordinator for the Omega privacy circuits. See docs/ceremony.md.
//
//   node ceremony/coordinator.mjs init      <dir> [--title T] [--ptau F] [--dry-run]
//   node ceremony/coordinator.mjs next      <dir>                     # what to send to the next participant
//   node ceremony/coordinator.mjs bundle    <dir> --out PUBLIC_DIR [--base-url URL] [--app-url URL] [--upload-url URL]
//                                             [--contact TEXT] [--no-ptau]   # static files + link for the browser page
//   node ceremony/coordinator.mjs accept    <dir> --name NAME [--attestation URL] [--statement TEXT]
//                                             [--attestation-file F] (<zkey> <zkey> | --from INCOMING_SLOT_DIR)
//   node ceremony/coordinator.mjs attest    <dir> --index N [--url URL] [--statement TEXT]   # public post, after the fact
//   node ceremony/coordinator.mjs announce  <dir> --block-number N [--rpc URL]   # fix the beacon block in advance
//   node ceremony/coordinator.mjs beacon    <dir> --rpc URL [--block-hash 0x..] [--iterations-exp 10]   # waits for finality
//   node ceremony/coordinator.mjs finalize  <dir>                     # full verify, vkeys, Solidity verifiers
//   node ceremony/coordinator.mjs render    <dir>                     # transcript.json -> transcript.md
//   node ceremony/coordinator.mjs install   <dir> --confirm-replace-verifiers   # only for a real, verified ceremony
//   node ceremony/coordinator.mjs install   <dir> --sandbox TMP_DIR             # same steps on a throw-away copy
//        install = copy final zkeys/vkeys/verifiers, regenerate fixtures, run the privacy test suites (--no-tests: skip)
//
// The coordinator holds no secret. Every step it takes can be re-checked by anyone with ceremony/verify.mjs.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  CIRCUITS, CIRCUITS_ROOT, TRANSCRIPT_SCHEMA, manifest, defaultPtauPath, blake2b, sha256, sha256Str, hashHex,
  prettyHash, toolVersions, snarkjs, captureLogger, verifyZkeyFromInit, verifyZkeyFromR1cs, pad4, readJson,
  writeJson, renderSolidityVerifier, die, ROUND_SCHEMA, ATTESTATION_SCHEMA, checkAttestation,
} from "./lib.mjs";
import { renderMd, receiptFields } from "./transcript-lib.mjs";

const argv = process.argv.slice(2);
const cmd = argv[0];
const dir = argv[1] ? path.resolve(argv[1]) : null;
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k) => argv.includes(k);
const BOOL_FLAGS = ["--dry-run", "--confirm-replace-verifiers", "--allow-unfinalized", "--no-ptau", "--no-tests"];
const positional = () => {
  const out = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith("--")) { if (!BOOL_FLAGS.includes(argv[i])) i++; continue; }
    out.push(argv[i]);
  }
  return out;
};
const now = () => new Date().toISOString();
const tpath = () => path.join(dir, "transcript.json");
const load = () => { if (!fs.existsSync(tpath())) die(`no transcript.json in ${dir}; run init first`); return readJson(tpath()); };
const save = (t) => { writeJson(tpath(), t); fs.writeFileSync(path.join(dir, "transcript.md"), renderMd(t)); };
const zk = (circ, i) => path.join(dir, "zkeys", `${circ}_${pad4(i)}.zkey`);
const relZ = (circ, i) => path.relative(dir, zk(circ, i));

async function rpc(url, method, params) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw new Error(JSON.stringify(j.error));
  return j.result;
}

// ---------------------------------------------------------------- init
async function init() {
  if (fs.existsSync(tpath())) die(`${dir} already holds a ceremony`);
  const ptau = path.resolve(opt("--ptau", defaultPtauPath()));
  const m = manifest();
  if (!fs.existsSync(ptau)) die(`missing ${ptau}; run node ceremony/fetch-ptau.mjs`);
  const ptauB2 = blake2b(ptau);
  if (ptauB2 !== m.blake2b) die(`ptau blake2b ${ptauB2} does not match manifest ${m.blake2b}`);
  for (const d of ["r1cs", "zkeys", "attestations", "final"]) fs.mkdirSync(path.join(dir, d), { recursive: true });

  const t = {
    schema: TRANSCRIPT_SCHEMA,
    title: opt("--title", "Omega privacy pools - Groth16 phase-2 trusted setup"),
    dryRun: flag("--dry-run"),
    createdAt: now(),
    tools: toolVersions(),
    phase1: { file: m.file, blake2b: ptauB2, power: m.power, hashSource: m.hashSource.urls[0], downloadUrls: m.downloadUrls },
    circuits: {},
    contributions: [],
    beacon: null,
    final: null,
  };
  for (const c of CIRCUITS) {
    console.log(`[init] circom ${c.src}`);
    execFileSync("circom", [path.join(CIRCUITS_ROOT, c.src), "--r1cs", "--wasm", "--sym", "-o", path.join(dir, "r1cs"),
      "-l", path.join(CIRCUITS_ROOT, "node_modules")], { stdio: ["ignore", "ignore", "inherit"] });
    const r1cs = path.join(dir, "r1cs", `${c.id}.r1cs`);
    const srcHash = sha256Str([c.src, ...c.includes].map((f) => fs.readFileSync(path.join(CIRCUITS_ROOT, f))).join(""));
    console.log(`[init] groth16 setup ${c.id} (initial zkey, no contribution yet)`);
    const cap = captureLogger();
    const csHash = await snarkjs.zKey.newZKey(r1cs, ptau, zk(c.id, 0), cap.logger);
    if (!(csHash instanceof Uint8Array)) die(`newZKey failed for ${c.id}: ${cap.lines.join(" | ")}`);
    t.circuits[c.id] = {
      source: c.src,
      sourcesSha256: srcHash,
      r1csSha256: sha256(r1cs),
      circuitHash: hashHex(csHash),
      initialZkey: { file: relZ(c.id, 0), blake2b: blake2b(zk(c.id, 0)) },
      contract: c.contract,
      nPublic: c.nPublic,
    };
  }
  save(t);
  console.log(`[init] ceremony created in ${dir}`);
  next();
}

// ---------------------------------------------------------------- next
function next() {
  const t = load();
  const k = t.contributions.length;
  if (t.beacon) { console.log("Contributions are closed (beacon applied). Run finalize."); return; }
  console.log(`\nNext participant is #${k + 1}. Send them these ${CIRCUITS.length} files:`);
  for (const c of CIRCUITS) console.log(`  ${path.join(dir, relZ(c.id, k))}   blake2b ${blake2b(zk(c.id, k)).slice(0, 32)}...`);
  console.log(`\nBrowser path (no install): node ceremony/coordinator.mjs bundle ${dir} --out <public dir> --base-url <URL>  -> send them the printed link.`);
  console.log(`\nCommand-line path (in a checkout of this repo, after npm ci in contracts/circuits):`);
  const pairs = CIRCUITS.map((c) => `${c.id}_${pad4(k)}.zkey ${c.id}_${pad4(k + 1)}.zkey`).join(" ");
  console.log(`  node ceremony/contribute.mjs ${pairs} --name "<public name>"`);
  console.log(`\nWhen the outputs come back:`);
  console.log(`  node ceremony/coordinator.mjs accept ${dir} --name "<public name>" ${CIRCUITS.map((c) => `<path>/${c.id}_${pad4(k + 1)}.zkey`).join(" ")}`);
}

// ---------------------------------------------------------------- accept
async function accept() {
  const t = load();
  if (t.beacon) die("contributions are closed: the beacon has been applied");
  if (t.beaconAnnouncement) die("the beacon block is already announced; no more contributions may be accepted");
  const name = opt("--name");
  if (!name) die("--name is required (the participant's public name or handle)");
  const k = t.contributions.length;
  let files = positional();
  let attFile = opt("--attestation-file", null);
  const from = opt("--from", null);
  if (from) {
    // An upload-server slot directory (incoming/slot-NNNN) or a folder the participant's files were saved into.
    files = CIRCUITS.map((c) => path.join(from, `${c.id}_${pad4(k + 1)}.zkey`));
    const a = path.join(from, `attestation_${pad4(k + 1)}.json`);
    if (!attFile && fs.existsSync(a)) attFile = a;
  }
  const ptau = defaultPtauPath();
  const entry = { index: k + 1, name, acceptedAt: now(), attestation: opt("--attestation", null), statement: opt("--statement", null), method: null, circuits: {} };
  const found = {};
  for (const c of CIRCUITS) {
    const f = files.find((x) => path.basename(x).startsWith(c.id + "_"));
    if (!f) die(`no file for ${c.id} among ${files.join(", ")}`);
    if (!fs.existsSync(f)) die(`missing ${f}`);
    console.log(`[accept] verifying ${f} against the initial zkey + ptau`);
    const v = await verifyZkeyFromInit(zk(c.id, 0), ptau, f);
    if (!v.ok) die(`${f} failed verification:\n${v.log.join("\n")}`);
    if (v.contributions.length !== k + 1) die(`${f} has ${v.contributions.length} contributions, expected ${k + 1}`);
    for (let i = 0; i < k; i++) {
      const prev = t.contributions[i].circuits[c.id].contributionHash;
      if (v.contributions[i].contributionHash !== prev) die(`${f}: contribution #${i + 1} does not match the transcript (not built on zkey ${pad4(k)})`);
    }
    const mine = v.contributions[k];
    if (mine.type !== "contribution") die(`${f}: last step is a ${mine.type}, not a contribution`);
    // RT3-CER-01: the zkey's contribution name is free text; a line break in it would bleed into the parsed hash.
    if (!/^[0-9a-f]{128}$/.test(mine.contributionHash)) die(`${f}: the contribution name inside the zkey breaks the hash read-out; contribute again with a plain one-line name`);
    if (v.circuitHash && v.circuitHash !== t.circuits[c.id].circuitHash) die(`${f}: circuit hash mismatch`);
    found[c.id] = { file: f, contributionHash: mine.contributionHash, nameInZkey: mine.name, sha256: sha256(f) };
  }
  // Optional receipt: browser attestation_NNNN.json, or the <out>.contribution.json files contribute.mjs writes.
  const receipts = attFile ? [attFile] : CIRCUITS.map((c) => found[c.id].file + ".contribution.json").filter((x) => fs.existsSync(x));
  for (const r of receipts) {
    const att = readJson(r);
    const problems = checkAttestation(att, { slot: k + 1, found });
    if (problems.length) die(`receipt ${r} does not match the files:\n  ${problems.join("\n  ")}`);
    const dest = path.join(dir, "attestations", `${pad4(k + 1)}-${path.basename(r)}`);
    fs.copyFileSync(r, dest);
    entry.receipts = [...(entry.receipts || []), { file: path.relative(dir, dest), sha256: sha256(dest) }];
    if (att.schema === ATTESTATION_SCHEMA) {
      entry.method = "browser";
      // Red team RT3-CER-01: every receipt field is participant-written; keep only clean, bounded values.
      const rf = receiptFields(att);
      if (!entry.statement && rf.statement) entry.statement = rf.statement;
      entry.tools = rf.tools;
      entry.browserVerify = rf.browserVerify;
      if (att.participant !== name) console.log(`  note: the receipt names "${att.participant}", recorded as "${name}"`);
    } else entry.method = "cli";
  }
  for (const c of CIRCUITS) {
    fs.copyFileSync(found[c.id].file, zk(c.id, k + 1));
    entry.circuits[c.id] = { contributionHash: found[c.id].contributionHash, nameInZkey: found[c.id].nameInZkey, file: relZ(c.id, k + 1), blake2b: blake2b(zk(c.id, k + 1)), sha256: found[c.id].sha256 };
    console.log(`  ok. ${c.id} contribution #${k + 1} hash:\n${prettyHash(found[c.id].contributionHash).replace(/^/gm, "    ")}`);
  }
  t.contributions.push(entry);
  save(t);
  console.log(`[accept] participant #${k + 1} "${name}" recorded${receipts.length ? " with receipt" : ""}. Publish transcript.md so they can check their hash.`);
  next();
}

// ---------------------------------------------------------------- attest
function attest() {
  const t = load();
  const n = Number(opt("--index"));
  const e = t.contributions.find((c) => c.index === n);
  if (!e) die(`no contribution #${opt("--index")}`);
  const url = opt("--url", null);
  const st = opt("--statement", null);
  if (!url && !st) die("--url and/or --statement required");
  e.publications = [...(e.publications || []), { url, statement: st, addedAt: now() }];
  save(t);
  console.log(`[attest] #${n} ${e.name}: recorded ${url || "statement"}`);
}

// ---------------------------------------------------------------- bundle
/** Copy src to dest unless dest already holds the same bytes. */
function copyIfChanged(src, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size === fs.statSync(src).size && sha256(dest) === sha256(src)) return false;
  fs.copyFileSync(src, dest);
  return true;
}

async function bundle() {
  const t = load();
  const out = opt("--out") ? path.resolve(opt("--out")) : die("--out PUBLIC_DIR is required (the folder you upload to the static host)");
  const k = t.contributions.length;
  const baseUrl = (opt("--base-url", "") || "").replace(/\/+$/, "");
  const appUrl = (opt("--app-url", "https://app.omegavault.tech") || "").replace(/\/+$/, "");
  const uploadUrl = opt("--upload-url", null);
  const m = manifest();
  for (const d of ["common", "attestations"]) fs.mkdirSync(path.join(out, d), { recursive: true });

  // Shared files: circuits (r1cs) and, unless --no-ptau, the public phase-1 file (for the in-browser check).
  const common = {};
  for (const c of CIRCUITS) {
    const r = path.join(dir, "r1cs", `${c.id}.r1cs`);
    copyIfChanged(r, path.join(out, "common", `${c.id}.r1cs`));
    common[c.id] = { url: `../common/${c.id}.r1cs`, sha256: t.circuits[c.id].r1csSha256, r1csSha256: t.circuits[c.id].r1csSha256, bytes: fs.statSync(r).size };
  }
  let ptauRef;
  if (!flag("--no-ptau")) {
    const p = defaultPtauPath();
    copyIfChanged(p, path.join(out, "common", m.file));
    ptauRef = { file: m.file, url: `../common/${m.file}`, sha256: m.sha256, blake2b: m.blake2b, bytes: m.sizeBytes };
  }
  for (const f of fs.readdirSync(path.join(dir, "attestations"))) copyIfChanged(path.join(dir, "attestations", f), path.join(out, "attestations", f));
  fs.copyFileSync(tpath(), path.join(out, "transcript.json"));
  fs.copyFileSync(path.join(dir, "transcript.md"), path.join(out, "transcript.md"));

  if (t.beaconAnnouncement || t.beacon) {
    // Contributions are closed: publish the final keys instead of a new round.
    if (t.final) {
      fs.mkdirSync(path.join(out, "final"), { recursive: true });
      for (const c of CIRCUITS) for (const k2 of ["zkey", "vkey", "verifier"]) copyIfChanged(path.join(dir, t.final[c.id][k2].file), path.join(out, "final", path.basename(t.final[c.id][k2].file)));
      console.log(`[bundle] final keys, vkeys and verifiers copied to ${path.join(out, "final")}`);
    }
    writeJson(path.join(out, "current.json"), { closed: true, contributions: k, final: !!t.final });
    console.log(`[bundle] contributions are closed (beacon ${t.beacon ? "applied" : "announced"}); no participant link.`);
    return;
  }

  const roundDir = path.join(out, `round-${pad4(k)}`);
  fs.mkdirSync(roundDir, { recursive: true });
  const rm = {
    schema: ROUND_SCHEMA,
    title: t.title,
    dryRun: t.dryRun,
    createdAt: now(),
    round: k,
    circuits: CIRCUITS.map((c) => {
      const src = zk(c.id, k);
      copyIfChanged(src, path.join(roundDir, path.basename(src)));
      return { id: c.id, circuitHash: t.circuits[c.id].circuitHash, zkey: { file: path.basename(src), url: path.basename(src), sha256: sha256(src), blake2b: blake2b(src), bytes: fs.statSync(src).size }, r1cs: common[c.id] };
    }),
    ...(ptauRef ? { ptau: ptauRef } : {}),
    chain: t.contributions.map((p) => ({ index: p.index, name: p.name, hashes: Object.fromEntries(CIRCUITS.map((c) => [c.id, p.circuits[c.id].contributionHash])) })),
    upload: uploadUrl ? { url: uploadUrl } : null,
    transcript: { json: "../transcript.json", md: "../transcript.md" },
    contact: opt("--contact", null),
  };
  writeJson(path.join(roundDir, "manifest.json"), rm);
  writeJson(path.join(out, "current.json"), { round: k, nextSlot: k + 1, manifest: `round-${pad4(k)}/manifest.json` });

  // Upload token for the next slot (private: kept in the ceremony dir, read by upload-server.mjs, never published).
  let token = null;
  if (uploadUrl) {
    const tf = path.join(dir, "upload-tokens.json");
    const tokens = fs.existsSync(tf) ? readJson(tf) : {};
    token = tokens[String(k + 1)] || crypto.randomBytes(24).toString("base64url");
    tokens[String(k + 1)] = token;
    writeJson(tf, tokens);
    fs.chmodSync(tf, 0o600);
  }
  const manifestUrl = baseUrl ? `${baseUrl}/round-${pad4(k)}/manifest.json` : `<base URL>/round-${pad4(k)}/manifest.json`;
  const link = `${appUrl}/ceremony?round=${baseUrl ? encodeURIComponent(manifestUrl) : manifestUrl}&slot=${k + 1}${token ? `#token=${token}` : ""}`;
  writeJson(path.join(dir, "last-bundle.json"), { round: k, slot: k + 1, out, manifestUrl, link });
  console.log(`[bundle] round ${k} (next contribution #${k + 1}) written to ${roundDir}`);
  console.log(`  upload the whole ${out} folder to the static host${baseUrl ? ` (${baseUrl})` : ""}; it must send CORS headers for ${appUrl}`);
  console.log(`  and ${appUrl} must be built with VITE_CEREMONY_ORIGINS=${baseUrl ? new URL(baseUrl).origin : "<host origin>"}${uploadUrl ? `,${new URL(uploadUrl).origin}` : ""}`);
  console.log(`\nParticipant #${k + 1} link${token ? " (private: holds their upload token)" : ""}:\n  ${link}`);
  console.log(`\nNo-server alternative: send them ${path.join(roundDir, "manifest.json")} and the ${CIRCUITS.length} .zkey files; they open them on ${appUrl}/ceremony.`);
}

// ---------------------------------------------------------------- announce / beacon
async function announce() {
  const t = load();
  if (t.contributions.length === 0) die("accept at least one contribution first");
  const n = Number(opt("--block-number"));
  if (!Number.isInteger(n) || n <= 0) die("--block-number N is required");
  const ann = { chain: "ethereum-mainnet", blockNumber: n, announcedAt: now(), afterContribution: t.contributions.length };
  const url = opt("--rpc");
  if (url) {
    const head = parseInt(await rpc(url, "eth_blockNumber", []), 16);
    if (n <= head + 50) die(`block ${n} is not far enough in the future (head ${head}); pick at least head + 300 (about 1 hour)`);
    ann.headAtAnnouncement = head;
  }
  t.beaconAnnouncement = ann;
  save(t);
  console.log(`[announce] beacon = hash of Ethereum mainnet block ${n}. Publish this now (transcript.md, social, repo), BEFORE that block exists.`);
}

async function beacon() {
  const t = load();
  const ann = t.beaconAnnouncement;
  if (!ann) die("run announce first: the beacon block must be fixed publicly before it is mined");
  if (t.beacon) die("beacon already applied");
  let hash = opt("--block-hash");
  const url = opt("--rpc");
  if (url) {
    const b = await rpc(url, "eth_getBlockByNumber", ["0x" + ann.blockNumber.toString(16), false]);
    if (!b) die(`block ${ann.blockNumber} not available yet`);
    if (!flag("--allow-unfinalized")) {
      const fin = await rpc(url, "eth_getBlockByNumber", ["finalized", false]);
      if (parseInt(fin.number, 16) < ann.blockNumber) die(`block ${ann.blockNumber} is not finalized yet (finalized: ${parseInt(fin.number, 16)}); retry in a few minutes`);
    }
    if (hash && hash.toLowerCase() !== b.hash.toLowerCase()) die(`--block-hash ${hash} != RPC ${b.hash}`);
    hash = b.hash;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash || "")) die("--block-hash 0x<64 hex> (or --rpc) required");
  if (!url) console.log("[beacon] WARNING: no --rpc; make sure the block is finalized and the hash is right (verify.mjs --rpc will check it)");
  const hex = hash.slice(2).toLowerCase();
  const iters = Number(opt("--iterations-exp", "10"));
  const k = t.contributions.length;
  t.beacon = { ...ann, blockHash: "0x" + hex, iterationsExp: iters, appliedAt: now(), circuits: {} };
  for (const c of CIRCUITS) {
    const out = path.join(dir, "final", `${c.id}.zkey`);
    console.log(`[beacon] ${c.id}: zkey ${pad4(k)} + beacon(block ${ann.blockNumber}, 2^${iters} iterations)`);
    const cap = captureLogger();
    const h = await snarkjs.zKey.beacon(zk(c.id, k), out, `Final beacon: Ethereum mainnet block ${ann.blockNumber}`, hex, iters, cap.logger);
    if (!(h instanceof Uint8Array)) die(`beacon failed: ${cap.lines.join(" | ")}`);
    t.beacon.circuits[c.id] = { contributionHash: hashHex(h), file: path.relative(dir, out), blake2b: blake2b(out) };
  }
  save(t);
  console.log("[beacon] applied. Run finalize.");
}

// ---------------------------------------------------------------- finalize
async function finalize() {
  const t = load();
  if (!t.beacon) die("apply the beacon first");
  const ptau = defaultPtauPath();
  t.final = {};
  for (const c of CIRCUITS) {
    const z = path.join(dir, "final", `${c.id}.zkey`);
    const r1cs = path.join(dir, "r1cs", `${c.id}.r1cs`);
    console.log(`[finalize] full verification of ${c.id} (r1cs + ptau + all ${t.contributions.length + 1} steps)`);
    const v = await verifyZkeyFromR1cs(r1cs, ptau, z);
    if (!v.ok) die(`final zkey for ${c.id} failed verification:\n${v.log.join("\n")}`);
    const vkey = await snarkjs.zKey.exportVerificationKey(z);
    const vkeyFile = path.join(dir, "final", `${c.id}.vkey.json`);
    writeJson(vkeyFile, vkey);
    const sol = await renderSolidityVerifier(z, c, [
      `Source: snarkjs groth16 verifier template, verification key from the ${t.dryRun ? "DRY-RUN " : ""}ceremony final zkey`,
      `zkey sha256: ${sha256(z)}`,
      `Setup: phase 1 ${t.phase1.file} (blake2b ${t.phase1.blake2b.slice(0, 16)}...), phase 2 with ${t.contributions.length} contribution(s)`,
      `  + beacon (Ethereum mainnet block ${t.beacon.blockNumber}). Transcript: ceremony transcript.json; check with ceremony/verify.mjs.`,
      ...(t.dryRun ? ["DRY RUN: simulated participants on one machine. NOT a trusted setup."] : []),
    ]);
    const solFile = path.join(dir, "final", `${c.contract}.sol`);
    fs.writeFileSync(solFile, sol);
    t.final[c.id] = {
      zkey: { file: path.relative(dir, z), blake2b: blake2b(z), sha256: sha256(z) },
      vkey: { file: path.relative(dir, vkeyFile), sha256: sha256(vkeyFile) },
      verifier: { file: path.relative(dir, solFile), sha256: sha256(solFile), contract: c.contract },
      contributionsVerified: v.contributions.length,
    };
  }
  t.finalizedAt = now();
  save(t);
  console.log(`[finalize] done. Publish ${dir}/transcript.{json,md}, the final/ directory and every zkeys/ file.`);
}

// ---------------------------------------------------------------- install
const CONTRACTS_ROOT = path.resolve(CIRCUITS_ROOT, "..");
const FORGE = fs.existsSync(path.join(process.env.HOME || "", ".foundry/bin/forge")) ? path.join(process.env.HOME, ".foundry/bin/forge") : "forge";

/**
 * Throw-away copy of the parts of contracts/ the privacy suites need: src, test, lib,
 * foundry.toml, the circuits scripts and fixtures, node_modules (symlink) and build/ holding the ceremony's r1cs + wasm.
 */
function makeSandbox(root, t) {
  if (fs.existsSync(root) && fs.readdirSync(root).length) die(`${root} is not empty`);
  const cp = (rel) => fs.cpSync(path.join(CONTRACTS_ROOT, rel), path.join(root, rel), { recursive: true });
  for (const rel of ["foundry.toml", "remappings.txt", "src", "lib", "test", "circuits/scripts", "circuits/src", "circuits/fixtures", "circuits/package.json"]) cp(rel);
  fs.mkdirSync(path.join(root, "deployments"), { recursive: true });
  fs.symlinkSync(path.join(CIRCUITS_ROOT, "node_modules"), path.join(root, "circuits/node_modules"), "dir");
  const b = path.join(root, "circuits/build");
  fs.mkdirSync(b, { recursive: true });
  for (const c of CIRCUITS) {
    fs.copyFileSync(path.join(dir, "r1cs", `${c.id}.r1cs`), path.join(b, `${c.id}.r1cs`));
    fs.cpSync(path.join(dir, "r1cs", `${c.id}_js`), path.join(b, `${c.id}_js`), { recursive: true });
    const sym = path.join(dir, "r1cs", `${c.id}.sym`);
    if (fs.existsSync(sym)) fs.copyFileSync(sym, path.join(b, `${c.id}.sym`));
    else {
      // Ceremonies initialised before --sym: the red-team script needs the symbol file; recompile it (same sources).
      const tmp = fs.mkdtempSync(path.join(root, ".sym-"));
      execFileSync("circom", [path.join(root, "circuits", c.src), "--r1cs", "--sym", "-o", tmp, "-l", path.join(CIRCUITS_ROOT, "node_modules")], { stdio: "ignore" });
      if (sha256(path.join(tmp, `${c.id}.r1cs`)) !== t.circuits[c.id].r1csSha256) die(`recompiled ${c.id} differs from the ceremony circuit`);
      fs.copyFileSync(path.join(tmp, `${c.id}.sym`), path.join(b, `${c.id}.sym`));
      fs.rmSync(tmp, { recursive: true });
    }
    if (sha256(path.join(b, `${c.id}.r1cs`)) !== t.circuits[c.id].r1csSha256) die(`ceremony r1cs for ${c.id} does not match its transcript`);
  }
  return root;
}

function run(cmd, args, cwd) {
  console.log(`[install] $ ${[cmd, ...args].join(" ")}   (in ${cwd})`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, PATH: `${process.env.PATH}:${path.join(process.env.HOME || "", ".foundry/bin")}` } });
}

function install() {
  const t = load();
  if (!t.final) die("finalize first");
  const sandbox = opt("--sandbox", null);
  let root;
  if (sandbox) {
    root = makeSandbox(path.resolve(sandbox), t);
    console.log(`[install] sandbox ${root} (the repository's verifiers, keys and fixtures are not touched)`);
  } else {
    if (!flag("--confirm-replace-verifiers")) die("install replaces build/*.zkey, src/privacy/generated verifiers and the fixtures; pass --confirm-replace-verifiers (or --sandbox DIR to try it on a copy)");
    if (t.dryRun) die("refusing to install a dry-run ceremony into the repository (use --sandbox)");
    root = CONTRACTS_ROOT;
    for (const c of CIRCUITS) {
      const buildR1cs = path.join(CIRCUITS_ROOT, "build", `${c.id}.r1cs`);
      if (!fs.existsSync(buildR1cs) || sha256(buildR1cs) !== t.circuits[c.id].r1csSha256)
        die(`build/${c.id}.r1cs differs from the ceremony circuit; recompile (circom) the same sources first so the wasm prover matches`);
    }
  }
  const gen = path.join(root, "src/privacy/generated");
  for (const c of CIRCUITS) {
    fs.copyFileSync(path.join(dir, t.final[c.id].zkey.file), path.join(root, "circuits/build", `${c.id}.zkey`));
    fs.copyFileSync(path.join(dir, t.final[c.id].vkey.file), path.join(root, "circuits/build", `${c.id}.vkey.json`));
    fs.copyFileSync(path.join(dir, t.final[c.id].verifier.file), path.join(gen, `${c.contract}.sol`));
    if (sha256(path.join(gen, `${c.contract}.sol`)) !== t.final[c.id].verifier.sha256) die(`${c.contract}.sol copy differs from the transcript`);
    console.log(`[install] ${c.id}: circuits/build/${c.id}.zkey, circuits/build/${c.id}.vkey.json, src/privacy/generated/${c.contract}.sol`);
  }
  // Regenerate every fixture that embeds proofs made with the old keys.
  run(process.execPath, ["scripts/fixtures.js"], path.join(root, "circuits"));
  run(process.execPath, ["test/privacy/scripts/shielded-prover.cjs", "fixtures"], root);
  if (flag("--no-tests")) {
    console.log("[install] --no-tests: run `node circuits/scripts/redteam-circuit.js` and `forge test --match-path 'test/privacy/**'` yourself");
    return;
  }
  run(process.execPath, ["scripts/redteam-circuit.js"], path.join(root, "circuits"));
  run(FORGE, ["test", "--match-path", "test/privacy/**"], root);
  const report = { installedAt: now(), root, sandbox: !!sandbox, ceremony: dir, verifiers: Object.fromEntries(CIRCUITS.map((c) => [c.contract, t.final[c.id].verifier.sha256])), fixtures: sha256(path.join(root, "circuits/fixtures/privacy_fixtures.json")), tests: "forge test --match-path test/privacy/** passed; redteam-circuit.js passed" };
  writeJson(path.join(dir, sandbox ? "install-sandbox.json" : "install.json"), report);
  console.log(`[install] done: keys installed, fixtures regenerated, privacy suites passed (${sandbox ? "sandbox" : "repository"}).`);
  if (!sandbox) console.log("[install] next: node ceremony/verify.mjs <dir> --check-installed --rpc <mainnet RPC>, review the diff, commit verifiers + fixtures together");
}

// ---------------------------------------------------------------- main
const cmds = { init, next, accept, attest, bundle, announce, beacon, finalize, install, render: () => save(load()) };
if (!cmds[cmd] || !dir) {
  console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 19).join("\n"));
  process.exit(1);
}
try {
  await cmds[cmd]();
  process.exit(0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
