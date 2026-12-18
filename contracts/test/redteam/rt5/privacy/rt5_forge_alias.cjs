// Builds a PLONK ragequit proof whose Fiat-Shamir transcript hashes public signal IDX as (x + r) instead of x.
const path = require("path");
const fs = require("fs");
const C = path.resolve(__dirname, process.env.CIRCUITS_DIR || path.resolve(__dirname, "../../../../circuits"));
const snarkjs = require(path.join(__dirname, "snarkjs_patched.cjs"));
const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const fx = JSON.parse(fs.readFileSync(C + "/fixtures/privacy_fixtures.json"));
const be32 = (x) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
(async () => {
  const out = {};
  for (const [name, idx] of [["carol", 1], ["bob", 1], ["carolCommitment", 0]]) {
    const who = name.startsWith("carol") ? 2 : 1;
    const note = fx.native.deposits[who];
    const rq = fx.native.ragequits[name.startsWith("carol") ? "carol" : "bob"];
    const input = { value: note.value, label: note.label, context: rq.context, nullifier: note.nullifier, secret: note.secret };
    const honest = BigInt(rq.pub[idx]);
    globalThis.__ALIAS = { idx, raw: be32(honest + R) };
    const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, C + "/build/ragequit_main_js/ragequit_main.wasm", C + "/build/ragequit_main.zkey");
    globalThis.__ALIAS = null;
    const cd = JSON.parse("[" + (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace("][", "],[") + "]");
    const pub = cd[1].map((x) => BigInt(x));
    pub[idx] = pub[idx] + R;
    const vk = JSON.parse(fs.readFileSync(C + "/build/ragequit_main.vkey.json"));
    const offHonest = await snarkjs.plonk.verify(vk, publicSignals, proof);
    out[name] = { idx, proof: cd[0].map((x) => BigInt(x).toString()), pub: pub.map(String), offchainVerifyReducedSignals: offHonest };
    console.log(name, "idx", idx, "offchain verify (reduced signals, should be false since transcript differs):", offHonest);
  }
  fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
  process.exit(0);
})();
