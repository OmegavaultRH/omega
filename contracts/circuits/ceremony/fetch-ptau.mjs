#!/usr/bin/env node
// Download the public phase-1 file pinned in ptau-manifest.json and check its blake2b hash.
//
//   node ceremony/fetch-ptau.mjs            # download (if missing) + blake2b check
//   node ceremony/fetch-ptau.mjs --verify   # also run `snarkjs powersoftau verify` (a few minutes)
//
// The hash, not the download URL, is what is trusted: any mirror is fine as long as the blake2b matches the
// value published in the snarkjs README (see ptau-manifest.json "hashSource").
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { manifest, defaultPtauPath, blake2b, sha256, SNARKJS_BIN, die } from "./lib.mjs";

const m = manifest();
const dest = defaultPtauPath();
const verify = process.argv.includes("--verify");
fs.mkdirSync(path.dirname(dest), { recursive: true });

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const tmp = file + ".part";
  const out = fs.createWriteStream(tmp);
  let n = 0;
  for await (const chunk of res.body) {
    out.write(chunk);
    n += chunk.length;
    if (n % (8 << 20) < chunk.length) process.stdout.write(`\r  ${(n / 1e6).toFixed(1)} MB`);
  }
  await new Promise((r) => out.end(r));
  process.stdout.write("\n");
  fs.renameSync(tmp, file);
}

if (!fs.existsSync(dest)) {
  let ok = false;
  for (const url of m.downloadUrls) {
    console.log(`[ptau] downloading ${url}`);
    try { await download(url, dest); ok = true; break; } catch (e) { console.log(`  failed: ${e.message}`); }
  }
  if (!ok) die("no mirror worked; download the file manually to " + dest + " and re-run (the hash check is what matters)");
}

const b2 = blake2b(dest);
console.log(`[ptau] ${dest}`);
console.log(`  blake2b  ${b2}`);
console.log(`  expected ${m.blake2b}`);
if (b2 !== m.blake2b) {
  fs.renameSync(dest, dest + ".BAD");
  die("blake2b mismatch: file moved to " + dest + ".BAD. Do not use it.");
}
console.log(`  sha256   ${sha256(dest)}`);
console.log("  blake2b matches the published hash (snarkjs README, 'Prepare phase 2' table)");

if (verify) {
  console.log("[ptau] snarkjs powersoftau verify (checks every phase-1 contribution and the beacon)");
  execFileSync(SNARKJS_BIN, ["powersoftau", "verify", dest], { stdio: "inherit" });
}
