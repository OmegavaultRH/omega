// Post-processing of the snarkjs PLONK Solidity verifier, shared by scripts/export-solidity.js (writes
// src/privacy/generated) and contracts/script/deploy/plan-privacy.mjs (re-exports from the rebuilt zkey and requires
// the committed verifier body to be exactly this output). Pure string transform, deterministic.
"use strict";

// Defence in depth (red team RT5): the snarkjs 0.7.6 PLONK template checks that proof elements are < q but feeds the
// public signals into the transcript and PI computation mod q, so a signal aliased by +q verifies too. Insert
// checkField (the template's own helper: return false when v >= q) on every public signal, right after
// checkProofData() and before any use of _pubSignals. Strict anchors: the step fails if the template changes.
function addPublicSignalFieldChecks(src, circ, nPub) {
  const anchor = "\n            checkProofData()\n            calculateChallenges(pMem, _pubSignals)\n";
  if (src.split(anchor).length !== 2) throw new Error(`${circ}: checkProofData / calculateChallenges anchor not found exactly once`);
  if (!/function checkField\(v\) \{\n\s+if iszero\(lt\(v, q\)\) \{\n\s+mstore\(0, 0\)\n\s+return\(0,0x20\)/.test(src)) {
    throw new Error(`${circ}: unexpected checkField helper in the template`);
  }
  if (!/uint256 constant q  = 21888242871839275222246405745257275088548364400416034343698204186575808495617;/.test(src)) {
    throw new Error(`${circ}: unexpected scalar field constant`);
  }
  let checks = "\n            checkProofData()\n            // Public signals must be canonical field elements (< q); added by scripts/export-solidity.js.\n";
  for (let i = 0; i < nPub; i++) checks += `            checkField(calldataload(add(_pubSignals, ${i * 32})))\n`;
  checks += "            calculateChallenges(pMem, _pubSignals)\n";
  return src.replace(anchor, checks);
}

module.exports = { addPublicSignalFieldChecks };
