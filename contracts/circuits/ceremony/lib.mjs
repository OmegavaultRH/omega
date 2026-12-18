// Shared helpers for the Groth16 phase-2 ceremony tooling (coordinator, contribute, verify).
// Phase 1 is the public Hermez / Perpetual Powers of Tau file pinned in ptau-manifest.json.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

export const CEREMONY_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CIRCUITS_ROOT = path.resolve(CEREMONY_DIR, "..");
export const SNARKJS_BIN = path.join(CIRCUITS_ROOT, "node_modules/.bin/snarkjs");
export const TRANSCRIPT_SCHEMA = "omega-groth16-phase2-transcript/v1";
/** Round manifest read by the browser page (apps/web/src/ceremony/protocol.ts, same schema). */
export const ROUND_SCHEMA = "omega-ceremony-round/v1";
/** Receipt the browser page writes next to the output keys (one per circuit) (apps/web/src/ceremony/protocol.ts Attestation). */
export const ATTESTATION_SCHEMA = "omega-ceremony-contribution/v1";

const require = createRequire(import.meta.url);
// snarkjs 0.7.6 (via fastfile) does not close every FileHandle it opens (e.g. the ptau in zkey verify). Node >= 26
// turns "FileHandle closed during garbage collection" into a fatal error. Keep a reference to every handle so
// the GC never collects an open one; the OS closes them when these short-lived processes exit.
const keepHandles = [];
const origOpen = fs.promises.open.bind(fs.promises);
fs.promises.open = async (...a) => { const h = await origOpen(...a); keepHandles.push(h); return h; };
export const snarkjs = require(path.join(CIRCUITS_ROOT, "node_modules/snarkjs/build/main.cjs"));

// Circuits that go through the ceremony, in contribution order. Contract names match scripts/export-solidity.js.
// `includes`: the other source files the main file pulls in (hashed into the transcript's sourcesSha256).
// ragequit_main is circuit revision 2 (red team RT2-P-07): the classical pool's ragequit proof.
export const CIRCUITS = [
  { id: "withdraw_main", src: "src/withdraw_main.circom", includes: ["src/withdraw.circom", "src/merkle.circom"], contract: "WithdrawVerifier", nPublic: 6 },
  { id: "withdraw_pq_main", src: "src/withdraw_pq_main.circom", includes: ["src/withdraw.circom", "src/merkle.circom"], contract: "WithdrawPQVerifier", nPublic: 7 },
  { id: "ragequit_main", src: "src/ragequit_main.circom", includes: ["src/ragequit.circom"], contract: "RagequitVerifier", nPublic: 5 },
];
export const circuitById = (id) => {
  const c = CIRCUITS.find((x) => x.id === id);
  if (!c) throw new Error(`unknown circuit ${id}`);
  return c;
};

export const manifest = () => JSON.parse(fs.readFileSync(path.join(CEREMONY_DIR, "ptau-manifest.json"), "utf8"));
export const defaultPtauPath = () => path.join(CIRCUITS_ROOT, manifest().localPath);

export function hashFile(file, algo) {
  const h = crypto.createHash(algo);
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest("hex");
}
export const blake2b = (f) => hashFile(f, "blake2b512");
export const sha256 = (f) => hashFile(f, "sha256");
export const sha256Str = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Same layout snarkjs prints ("Contribution Hash:"), as one lowercase hex string without spaces. */
export const hashHex = (u8) => Buffer.from(u8).toString("hex");
/** Pretty 4x4 grouping that matches `snarkjs zkey verify` output, for humans comparing by eye. */
export function prettyHash(hex) {
  const groups = hex.match(/.{8}/g);
  const lines = [];
  for (let i = 0; i < 4; i++) lines.push(groups.slice(i * 4, i * 4 + 4).join(" "));
  return lines.join("\n");
}

export function toolVersions() {
  const ver = (p) => require(path.join(CIRCUITS_ROOT, "node_modules", p, "package.json")).version;
  let circom = "unavailable";
  try { circom = execFileSync("circom", ["--version"]).toString().trim(); } catch { /* not installed */ }
  return { snarkjs: ver("snarkjs"), circomlib: ver("circomlib"), circom, node: process.version };
}

/** Logger that records snarkjs output lines (used to read the contribution list out of `zkey verify`). */
export function captureLogger(echo = false) {
  const lines = [];
  const rec = (lvl) => (...a) => { const s = a.join(" "); lines.push(s); if (echo) console.log(s); };
  return { lines, logger: { info: rec("info"), warn: rec("warn"), error: rec("error"), debug: () => {} } };
}

/**
 * Parse the contribution list that snarkjs prints after a successful zkey verification.
 * snarkjs prints the newest contribution first; we return them oldest first (index 1 = first contribution).
 */
export function parseContributions(lines) {
  const out = [];
  let circuitHash = null;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    if (L.startsWith("Circuit Hash:")) circuitHash = L.split("\n").slice(1).join("").replace(/\s+/g, "");
    const m = /^contribution #(\d+) ?(.*?):\n([\s\S]*)$/.exec(L);
    if (m) {
      const c = { index: Number(m[1]), name: m[2], contributionHash: m[3].replace(/\s+/g, ""), type: "contribution" };
      const next = lines[i + 1] || "";
      const b = /^Beacon generator: ([0-9a-f]+)$/.exec(next);
      if (b) {
        c.type = "beacon";
        c.beaconHash = b[1];
        const it = /^Beacon iterations Exp: (\d+)$/.exec(lines[i + 2] || "");
        if (it) c.iterationsExp = Number(it[1]);
      }
      out.push(c);
    }
  }
  out.sort((a, b) => a.index - b.index);
  return { circuitHash, contributions: out };
}

/** Full check of a zkey: r1cs + ptau + every contribution's proof of knowledge + beacon derivation. */
export async function verifyZkeyFromR1cs(r1cs, ptau, zkey, { echo = false } = {}) {
  const cap = captureLogger(echo);
  const ok = await snarkjs.zKey.verifyFromR1cs(r1cs, ptau, zkey, cap.logger);
  return { ok: ok === true, ...parseContributions(cap.lines), log: cap.lines };
}

/** Cheaper check of a zkey against the coordinator's initial zkey (same checks, no R1CS re-evaluation). */
export async function verifyZkeyFromInit(initZkey, ptau, zkey, { echo = false } = {}) {
  const cap = captureLogger(echo);
  const ok = await snarkjs.zKey.verifyFromInit(initZkey, ptau, zkey, cap.logger);
  return { ok: ok === true, ...parseContributions(cap.lines), log: cap.lines };
}

export const pad4 = (n) => String(n).padStart(4, "0");
export const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
export const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2) + "\n");

/** Write the Solidity verifier exactly as scripts/export-solidity.js shapes it, with ceremony provenance. */
export async function renderSolidityVerifier(zkey, circuit, provenanceLines) {
  const template = fs.readFileSync(path.join(CIRCUITS_ROOT, "node_modules/snarkjs/templates/verifier_groth16.sol.ejs"), "utf8");
  let src = await snarkjs.zKey.exportSolidityVerifier(zkey, { groth16: template });
  src = src.replace(/^\/\*[\s\S]*?\*\/\s*/m, "");
  src = src.replace(/\/\/ SPDX-License-Identifier:.*\n/, "");
  src = src.replace(/contract Groth16Verifier/, `contract ${circuit.contract}`);
  if (!src.includes(`uint[${circuit.nPublic}] calldata _pubSignals`)) throw new Error(`unexpected public signal count for ${circuit.id}`);
  const v = toolVersions();
  const header = `// SPDX-License-Identifier: GPL-3.0
// GENERATED FILE - DO NOT EDIT.
// Generator: contracts/circuits/ceremony/coordinator.mjs finalize
// Tools: ${v.circom}, snarkjs ${v.snarkjs} (GPL-3.0), circomlib ${v.circomlib} (GPL-3.0)
${provenanceLines.map((l) => "// " + l).join("\n")}
`;
  return header + src;
}

/**
 * Check a participant's receipt against what `zkey verify` found in their files.
 * Browser receipts (ATTESTATION_SCHEMA) list every circuit; contribute.mjs writes one `<out>.contribution.json` per
 * circuit (no schema field). Returns a list of problems (empty = consistent).
 */
export function checkAttestation(att, { slot, found }) {
  const p = [];
  if (att.schema === ATTESTATION_SCHEMA) {
    if (att.slot !== slot) p.push(`receipt is for slot ${att.slot}, expected ${slot}`);
    for (const [id, f] of Object.entries(found)) {
      const c = (att.circuits || []).find((x) => x.id === id);
      if (!c) { p.push(`receipt has no entry for ${id}`); continue; }
      if (c.contributionHash !== f.contributionHash) p.push(`${id}: receipt hash differs from the hash inside the zkey`);
      if (c.output?.sha256 !== f.sha256) p.push(`${id}: receipt sha256 differs from the received file`);
    }
  } else if (att.contributionHash && att.output) {
    const id = Object.keys(found).find((x) => att.output.startsWith(x + "_"));
    if (!id) p.push(`receipt output ${att.output} matches no circuit`);
    else if (att.contributionHash !== found[id].contributionHash) p.push(`${id}: receipt hash differs from the hash inside the zkey`);
  } else p.push("unknown receipt format");
  return p;
}

export function die(msg) {
  console.error("ERROR: " + msg);
  process.exit(1);
}
