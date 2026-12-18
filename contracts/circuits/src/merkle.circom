// EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.
// Binary Merkle membership proof with circomlib Poseidon(2), fixed depth.
// Same structure as the Tornado Cash / Semaphore style fixed-depth tree; zero leaf = 0.
pragma circom 2.2.0;

include "../node_modules/circomlib/circuits/poseidon.circom";

template MerkleRoot(depth) {
    signal input leaf;
    signal input pathElements[depth];
    signal input pathIndices[depth]; // 0 = current node is left child, 1 = right child
    signal output root;

    signal hashes[depth + 1];
    signal left[depth];
    signal right[depth];
    component h[depth];

    hashes[0] <== leaf;
    for (var i = 0; i < depth; i++) {
        pathIndices[i] * (1 - pathIndices[i]) === 0; // boolean
        left[i] <== hashes[i] + pathIndices[i] * (pathElements[i] - hashes[i]);
        right[i] <== pathElements[i] + pathIndices[i] * (hashes[i] - pathElements[i]);
        h[i] = Poseidon(2);
        h[i].inputs[0] <== left[i];
        h[i].inputs[1] <== right[i];
        hashes[i + 1] <== h[i].out;
    }
    root <== hashes[depth];
}
