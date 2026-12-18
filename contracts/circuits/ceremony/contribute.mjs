#!/usr/bin/env node
// Participant step of the Omega Groth16 phase-2 ceremony. Run it on YOUR OWN machine. See docs/ceremony.md.
//
//   node ceremony/contribute.mjs <in.zkey> <out.zkey> [<in2.zkey> <out2.zkey> ...] [--name "public name"]
//
// What it does:
//   1. asks you to type random text (keystrokes and their timing are hashed; nothing is stored or echoed);
//   2. mixes that with 64 bytes from the OS CSPRNG (crypto.randomBytes); snarkjs mixes in another 64 OS bytes;
//   3. applies one fresh secret per zkey (snarkjs zkey contribute) and writes <out.zkey>;
//   4. prints each contribution hash and writes <out.zkey>.contribution.json. Publish those hashes (signed if you can).
//
// The secret exists only in this process's memory and is never written to disk. When the program exits it is gone.
// That deletion is the whole point: if at least one participant's secret is destroyed, nobody can forge proofs.
// If stdin is not a terminal (scripted runs), all of stdin is used as the "keyboard" entropy instead.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { snarkjs, blake2b, hashHex, prettyHash, captureLogger, toolVersions, writeJson, die } from "./lib.mjs";

const argv = process.argv.slice(2);
let name = "anonymous";
const files = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--name") name = argv[++i];
  else if (argv[i] === "-h" || argv[i] === "--help") { console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 15).join("\n")); process.exit(0); }
  else files.push(argv[i]);
}
if (files.length === 0 || files.length % 2) die("usage: node ceremony/contribute.mjs <in.zkey> <out.zkey> [<in2.zkey> <out2.zkey> ...] [--name NAME]");
const pairs = [];
for (let i = 0; i < files.length; i += 2) {
  const [inp, out] = [path.resolve(files[i]), path.resolve(files[i + 1])];
  if (!fs.existsSync(inp)) die(`missing ${inp}`);
  if (fs.existsSync(out)) die(`${out} exists; refusing to overwrite`);
  pairs.push([inp, out]);
}

async function keyboardEntropy() {
  const h = crypto.createHash("blake2b512");
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) h.update(chunk);
    return { digest: h.digest(), keys: -1 };
  }
  console.log("\nType random text: mash the keyboard, at least 64 keys, then press Enter.");
  console.log("(Nothing is shown or saved. Key timing is mixed in too.)\n");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let keys = 0;
  return await new Promise((resolve) => {
    process.stdin.on("data", (buf) => {
      if (buf[0] === 3) { process.stdin.setRawMode(false); console.log("\naborted"); process.exit(130); }
      const t = process.hrtime.bigint();
      const tb = Buffer.alloc(8); tb.writeBigUInt64BE(t);
      h.update(buf); h.update(tb);
      const enter = buf.includes(13) || buf.includes(10);
      if (!enter) { keys += buf.length; process.stdout.write(keys % 8 === 0 ? `\r  ${keys} keys` : ""); return; }
      if (keys < 64) { process.stdout.write(`\r  ${keys} keys - need at least 64, keep typing`); return; }
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write(`\r  ${keys} keys captured.            \n`);
      resolve({ digest: h.digest(), keys });
    });
  });
}

console.log("Omega privacy circuits - phase-2 contribution");
console.log(`Participant name (public, embedded in the zkey): ${name}`);
for (const [i, o] of pairs) console.log(`  ${path.basename(i)} -> ${path.basename(o)}   input blake2b ${blake2b(i).slice(0, 32)}...`);

const kb = await keyboardEntropy();
const master = crypto.createHash("blake2b512").update(crypto.randomBytes(64)).update(kb.digest).digest();
kb.digest.fill(0);

const results = [];
for (let idx = 0; idx < pairs.length; idx++) {
  const [inp, out] = pairs[idx];
  // A separate secret per circuit: OS randomness again + the master digest + the index.
  const seed = crypto.createHash("blake2b512").update(master).update(crypto.randomBytes(64)).update(Buffer.from([idx])).digest();
  const entropy = seed.toString("hex");
  seed.fill(0);
  console.log(`\n[contribute] ${path.basename(inp)} (this takes ~10-30 s)`);
  const cap = captureLogger();
  const h = await snarkjs.zKey.contribute(inp, out, name, entropy, cap.logger);
  if (!(h instanceof Uint8Array)) die(`contribution failed: ${cap.lines.join(" | ")}`);
  const r = {
    participant: name,
    input: path.basename(inp),
    inputBlake2b: blake2b(inp),
    output: path.basename(out),
    outputBlake2b: blake2b(out),
    contributionHash: hashHex(h),
    createdAt: new Date().toISOString(),
    tools: toolVersions(),
    keyboardKeys: kb.keys,
  };
  writeJson(out + ".contribution.json", r);
  results.push(r);
}
master.fill(0);

console.log("\n================ PUBLISH THIS ================");
for (const r of results) {
  console.log(`\n${r.output}  (from ${r.input})\nContribution hash:\n${prettyHash(r.contributionHash)}`);
}
console.log("\nSend the output zkey files back to the coordinator. Post the hashes above publicly (signed if you can),");
console.log("and check later that transcript.md lists them under your name. Then close this terminal.");
console.log("==============================================");
process.exit(0);
