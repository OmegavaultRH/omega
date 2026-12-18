// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title MerkleProofLib — sorted-pair keccak256 Merkle verification.
/// @notice Internal nodes are keccak256(min(a,b) ‖ max(a,b)). Leaves MUST be double-hashed by the
///         caller so that a 64-byte internal node can never be presented as a leaf.
library MerkleProofLib {
    function verify(bytes32[] calldata proof, bytes32 root, bytes32 leaf) internal pure returns (bool) {
        bytes32 h = leaf;
        for (uint256 i = 0; i < proof.length; ++i) {
            h = hashPair(h, proof[i]);
        }
        return h == root;
    }

    function hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32 r) {
        (bytes32 lo, bytes32 hi) = a < b ? (a, b) : (b, a);
        assembly ("memory-safe") {
            mstore(0x00, lo)
            mstore(0x20, hi)
            r := keccak256(0x00, 0x40)
        }
    }
}
