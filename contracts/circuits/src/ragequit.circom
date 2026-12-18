// EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.
//
// Ragequit (commitment) circuit, circuit revision 2 (2026-12-15, red team RT2-P-07). Same idea as the commitment
// proof 0xbow Privacy Pools use for ragequit (github.com/0xbow-io/privacy-pools-core, circuits/commitment.circom),
// written from scratch here. No new primitives: circomlib Poseidon, Num2Bits, IsZero only.
//
// Before revision 2 the classical pool's ragequit took (value, label, nullifier, secret) in calldata. Anyone who saw
// that calldata (mempool, RPC, sequencer, or a REVERTED ragequit) could prove a normal withdrawal of the same note
// whenever the label was ASP-approved, and take it first. With this circuit the depositor proves knowledge of the
// note's preimage instead. Only what the pool needs becomes public:
//
//   precommitment  = Poseidon(nullifier, secret)
//   commitment     = Poseidon(value, label, precommitment)      -> public output (must be a known leaf on chain)
//   nullifierHash  = Poseidon(nullifier)                        -> public output (marked spent on chain)
//
// The pool checks depositors[label] == msg.sender (original depositor), that the commitment is a leaf it inserted,
// and that `context` equals keccak256(RAGEQUIT_CONTEXT_DOMAIN, chainid, pool, SCOPE, msg.sender) mod r. A copy of
// the proof is therefore useless to anyone else, and nullifier / secret never leave the depositor's device.
//
// Public signals (snarkjs order: outputs first, then public inputs in declaration order):
//   [0] commitmentHash  [1] nullifierHash  [2] value  [3] label  [4] context
pragma circom 2.2.0;

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";

template Ragequit() {
    // ---- public inputs
    signal input value;
    signal input label;
    signal input context;   // keccak256(RAGEQUIT_CONTEXT_DOMAIN, chain id, pool, scope, depositor) mod r

    // ---- private inputs
    signal input nullifier;
    signal input secret;

    // ---- outputs
    signal output commitmentHash;
    signal output nullifierHash;

    component pre = Poseidon(2);
    pre.inputs[0] <== nullifier;
    pre.inputs[1] <== secret;

    component commitment = Poseidon(3);
    commitment.inputs[0] <== value;
    commitment.inputs[1] <== label;
    commitment.inputs[2] <== pre.out;
    commitmentHash <== commitment.out;

    component nh = Poseidon(1);
    nh.inputs[0] <== nullifier;
    nullifierHash <== nh.out;

    // same value range as the withdraw circuit (the pool also rejects value > 2^128 - 1)
    component vBits = Num2Bits(128);
    vBits.in <== value;

    // labels are never 0 (RT-11; the pool derives them from keccak and the ASP tree's empty leaf is 0)
    component labelIsZero = IsZero();
    labelIsZero.in <== label;
    labelIsZero.out === 0;

    // bind context into the constraint system explicitly (the PLONK verifier already binds public inputs; belt and braces)
    signal contextSquare;
    contextSquare <== context * context;
}
