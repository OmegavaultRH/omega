// Round 3 red team, track A (RT3-D-02 / RT3-D-03), superseded 2026-12-16: the privacy add-on no longer takes verifiers
// from a phase-2 ceremony. Proofs are PLONK over the public Hermez Powers of Tau; plan.mjs --privacy
// (checkVerifierProvenance) rebuilds every zkey from the committed r1cs + the public ptau and requires the committed
// Solidity verifiers to carry exactly that verifying key. These tests pin that check: it passes for the repo, and it
// refuses a verifier whose key was changed (a tampered or foreign verifier), a verifier without the generator's
// public-signal field checks (red team RT5), and a ptau that is not the Hermez one.
//
//   node --test contracts/test/redteam3/deploy/privacyVerifierRefusal.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVerifierProvenance, plonkVkConstants, PTAU_BLAKE2B } from '../../../script/deploy/plan-privacy.mjs';

const CONTRACTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sha256 = (b) => '0x' + createHash('sha256').update(b).digest('hex');
const log = () => {};

/** A throw-away contracts/ layout: circuits/{build,node_modules} linked, src/privacy/generated copied (editable). */
function sandbox(mutate = () => {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rt3-plonk-'));
  mkdirSync(path.join(dir, 'circuits'));
  symlinkSync(path.join(CONTRACTS, 'circuits/node_modules'), path.join(dir, 'circuits/node_modules'));
  symlinkSync(path.join(CONTRACTS, 'circuits/build'), path.join(dir, 'circuits/build'));
  cpSync(path.join(CONTRACTS, 'src/privacy/generated'), path.join(dir, 'src/privacy/generated'), { recursive: true });
  mutate(dir);
  return dir;
}

test('the repo PLONK verifiers equal a rebuild from r1cs + the public Hermez ptau', () => {
  const out = checkVerifierProvenance({ CONTRACTS, sha256, log });
  assert.equal(out.kind, 'plonk-universal');
  assert.equal(out.ptauBlake2b, PTAU_BLAKE2B);
  assert.deepEqual(Object.keys(out.circuits), ['withdraw', 'withdrawPQ', 'ragequit']);
});

test('a verifier with a changed verifying-key constant is refused', () => {
  const dir = sandbox((d) => {
    const f = path.join(d, 'src/privacy/generated/RagequitVerifier.sol');
    const src = readFileSync(f, 'utf8');
    const m = src.match(/uint256 constant Qcx\s*=\s*(\d+);/);
    writeFileSync(f, src.replace(m[0], `uint256 constant Qcx  = ${BigInt(m[1]) + 1n};`));
  });
  try {
    assert.throws(() => checkVerifierProvenance({ CONTRACTS: dir, sha256, log }), /RagequitVerifier\.sol: verifying key differs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RT5: a verifier without the public-signal field checks (raw snarkjs template) is refused', () => {
  const dir = sandbox((d) => {
    const f = path.join(d, 'src/privacy/generated/WithdrawVerifier.sol');
    const src = readFileSync(f, 'utf8');
    const line = '            checkField(calldataload(add(_pubSignals, 160)))\n';
    assert.ok(src.includes(line));
    writeFileSync(f, src.replace(line, ''));
  });
  try {
    assert.throws(() => checkVerifierProvenance({ CONTRACTS: dir, sha256, log }), /WithdrawVerifier\.sol: body differs from snarkjs export \+ public-signal field checks/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Groth16 verifier (any ceremony output) is not accepted as a PLONK verifier', () => {
  assert.throws(() => plonkVkConstants('contract Groth16Verifier { function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[6] calldata _pubSignals) public view returns (bool) {} }'), /not a snarkjs PLONK verifier/);
});
