#!/usr/bin/env node
// On-chain check of a ceremony's Solidity verifiers (forge, local EVM). Run after dryrun-prove.mjs.
//
//   node ceremony/forge-check.mjs <ceremony dir>
//
// Writes a throw-away Foundry project in <dir>/forge-check that compiles <dir>/final/*.sol and asserts that
//   - the new proof (from <dir>/proofs/*.calldata.json) is accepted by verifyProof;
//   - the old committed fixture proof is rejected;
//   - the new proof with one public signal changed is rejected.
// Does not touch contracts/src or contracts/test.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CIRCUITS, readJson, die } from "./lib.mjs";

const dir = process.argv[2] ? path.resolve(process.argv[2]) : die("usage: node ceremony/forge-check.mjs <ceremony dir>");
const t = readJson(path.join(dir, "transcript.json"));
const p = path.join(dir, "forge-check");
fs.rmSync(p, { recursive: true, force: true });
fs.mkdirSync(path.join(p, "src"), { recursive: true });
fs.mkdirSync(path.join(p, "test"), { recursive: true });
fs.writeFileSync(path.join(p, "foundry.toml"), `[profile.default]\nsrc = "src"\ntest = "test"\nout = "out"\nlibs = []\nsolc_version = "0.8.28"\nevm_version = "cancun"\noptimizer = true\noptimizer_runs = 200\n`);

const arr = (a) => `[${a.map((x) => `uint256(${BigInt(x)})`).join(", ")}]`;
const arr2 = (a) => `[${a.map(arr).join(", ")}]`;
let tests = "";
for (const c of CIRCUITS) {
  fs.copyFileSync(path.join(dir, t.final[c.id].verifier.file), path.join(p, "src", `${c.contract}.sol`));
  const cd = readJson(path.join(dir, "proofs", `${c.id}.calldata.json`));
  const n = c.nPublic;
  tests += `
    function test_${c.id}_newProofAccepted() public {
        ${c.contract} v = new ${c.contract}();
        uint256[${n}] memory pub = ${arr(cd.pub)};
        require(v.verifyProof(${arr(cd.a)}, ${arr2(cd.b)}, ${arr(cd.c)}, pub), "new proof rejected");
    }
    function test_${c.id}_oldFixtureProofRejected() public {
        ${c.contract} v = new ${c.contract}();
        uint256[${n}] memory pub = ${arr(cd.pub)};
        require(!v.verifyProof(${arr(cd.oldFixtureProof.a)}, ${arr2(cd.oldFixtureProof.b)}, ${arr(cd.oldFixtureProof.c)}, pub), "old proof accepted");
    }
    function test_${c.id}_tamperedSignalRejected() public {
        ${c.contract} v = new ${c.contract}();
        uint256[${n}] memory pub = ${arr(cd.pub)};
        pub[2] = pub[2] + 1;
        require(!v.verifyProof(${arr(cd.a)}, ${arr2(cd.b)}, ${arr(cd.c)}, pub), "tampered proof accepted");
    }
`;
}
fs.writeFileSync(path.join(p, "test", "CeremonyVerifier.t.sol"), `// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.20;
${CIRCUITS.map((c) => `import {${c.contract}} from "../src/${c.contract}.sol";`).join("\n")}

contract CeremonyVerifierCheck {${tests}}
`);
const env = { ...process.env, PATH: `${process.env.PATH}:${path.join(process.env.HOME || "", ".foundry/bin")}` };
execFileSync("forge", ["test", "-vv"], { cwd: p, stdio: "inherit", env });
