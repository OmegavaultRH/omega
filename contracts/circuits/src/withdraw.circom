// EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.
//
// Privacy-Pools-style withdrawal circuit, following the public design of 0xbow Privacy Pools v1
// (github.com/0xbow-io/privacy-pools-core, circuits/withdraw.circom) but written from scratch here with a
// fixed-depth tree instead of LeanIMT. No new primitives: circomlib Poseidon, Num2Bits, IsEqual only.
//
//   precommitment  = Poseidon(nullifier, secret)                      (PQ variant: Poseidon(nullifier, secret, authKeyHash))
//   commitment     = Poseidon(value, label, precommitment)
//   nullifierHash  = Poseidon(nullifier)
//   change note    = Poseidon(value - withdrawnValue, label, newPrecommitment)
//
// Revision 1 (2026-12-14, red team):
//   - RT-11: `label != 0` is enforced (circomlib IsZero). The ASP tree's empty leaf is 0, so without this a
//     label-0 note would be a member of every ASP root that has an empty slot.
//   - RT-10: private input `skipChange` (boolean). It may be 1 only when the remaining value is 0; the
//     newCommitmentHash output is then 0 and the contract inserts no change leaf. With skipChange = 0 a
//     zero-value change note is still produced (default: a full withdrawal then looks like a partial one).
//
// Public signals (snarkjs order: outputs first, then public inputs in declaration order):
//   [0] newCommitmentHash  [1] existingNullifierHash
//   [2] withdrawnValue [3] stateRoot [4] aspRoot [5] context  (PQ variant: [6] authKeyHash)
pragma circom 2.2.0;

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";
include "./merkle.circom";

template Withdraw(depth, pqAuth) {
    // ---- public inputs
    signal input withdrawnValue;
    signal input stateRoot;
    signal input aspRoot;
    signal input context;       // keccak256(withdrawal params, chain id, pool, scope) mod r, computed by the contract
    signal input authKeyHash;   // PQ variant only (must be 0 and unused otherwise)

    // ---- private inputs
    signal input label;
    signal input existingValue;
    signal input existingNullifier;
    signal input existingSecret;
    signal input newNullifier;
    signal input newSecret;
    signal input newAuthKeyHash; // PQ variant: one-time PQ key hash committed into the change note
    signal input skipChange;     // 1 = emit no change note (allowed only when the remaining value is 0)
    signal input statePathElements[depth];
    signal input statePathIndices[depth];
    signal input aspPathElements[depth];
    signal input aspPathIndices[depth];

    // ---- outputs
    signal output newCommitmentHash;
    signal output existingNullifierHash;

    // existing note
    component pre;
    component newPre;
    if (pqAuth == 1) {
        pre = Poseidon(3);
        pre.inputs[0] <== existingNullifier;
        pre.inputs[1] <== existingSecret;
        pre.inputs[2] <== authKeyHash;
        newPre = Poseidon(3);
        newPre.inputs[0] <== newNullifier;
        newPre.inputs[1] <== newSecret;
        newPre.inputs[2] <== newAuthKeyHash;
    } else {
        authKeyHash === 0;
        newAuthKeyHash === 0;
        pre = Poseidon(2);
        pre.inputs[0] <== existingNullifier;
        pre.inputs[1] <== existingSecret;
        newPre = Poseidon(2);
        newPre.inputs[0] <== newNullifier;
        newPre.inputs[1] <== newSecret;
    }

    component commitment = Poseidon(3);
    commitment.inputs[0] <== existingValue;
    commitment.inputs[1] <== label;
    commitment.inputs[2] <== pre.out;

    component nh = Poseidon(1);
    nh.inputs[0] <== existingNullifier;
    existingNullifierHash <== nh.out;

    // state tree membership of the commitment
    component stateTree = MerkleRoot(depth);
    stateTree.leaf <== commitment.out;
    for (var i = 0; i < depth; i++) {
        stateTree.pathElements[i] <== statePathElements[i];
        stateTree.pathIndices[i] <== statePathIndices[i];
    }
    stateTree.root === stateRoot;

    // association set membership of the label (ASP approved deposits)
    component aspTree = MerkleRoot(depth);
    aspTree.leaf <== label;
    for (var i = 0; i < depth; i++) {
        aspTree.pathElements[i] <== aspPathElements[i];
        aspTree.pathIndices[i] <== aspPathIndices[i];
    }
    aspTree.root === aspRoot;

    // value range checks: all values < 2^128, remaining >= 0
    component vBits = Num2Bits(128);
    vBits.in <== existingValue;
    component wBits = Num2Bits(128);
    wBits.in <== withdrawnValue;
    signal remaining;
    remaining <== existingValue - withdrawnValue;
    component rBits = Num2Bits(128);
    rBits.in <== remaining;

    // the change note must use a fresh nullifier
    component same = IsEqual();
    same.in[0] <== existingNullifier;
    same.in[1] <== newNullifier;
    same.out === 0;

    // RT-11: the label must be non-zero (0 is the ASP tree's empty leaf)
    component labelIsZero = IsZero();
    labelIsZero.in <== label;
    labelIsZero.out === 0;

    // RT-10: optional "no change note" for full withdrawals only
    skipChange * (1 - skipChange) === 0;
    skipChange * remaining === 0;

    component newCommitment = Poseidon(3);
    newCommitment.inputs[0] <== remaining;
    newCommitment.inputs[1] <== label;
    newCommitment.inputs[2] <== newPre.out;
    signal keepChange;
    keepChange <== 1 - skipChange;
    newCommitmentHash <== newCommitment.out * keepChange;

    // bind context into the constraint system explicitly (the PLONK verifier already binds public inputs; belt and braces)
    signal contextSquare;
    contextSquare <== context * context;
}
