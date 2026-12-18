// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MerkleProofLib} from "../../../src/economics/lib/MerkleProofLib.sol";

/// @notice Test-side sorted-pair Merkle tree builder matching MerkleProofLib. An odd node at the end of
///         a level is promoted unchanged.
library MerkleHelper {
    function root(bytes32[] memory leaves) internal pure returns (bytes32) {
        require(leaves.length > 0, "empty");
        bytes32[] memory level = leaves;
        while (level.length > 1) level = _next(level);
        return level[0];
    }

    function proof(bytes32[] memory leaves, uint256 index) internal pure returns (bytes32[] memory p) {
        p = new bytes32[](64);
        uint256 n;
        bytes32[] memory level = leaves;
        while (level.length > 1) {
            uint256 sib = index ^ 1;
            if (sib < level.length) p[n++] = level[sib];
            level = _next(level);
            index /= 2;
        }
        assembly ("memory-safe") {
            mstore(p, n)
        }
    }

    function _next(bytes32[] memory level) private pure returns (bytes32[] memory nxt) {
        nxt = new bytes32[]((level.length + 1) / 2);
        for (uint256 i = 0; i < level.length; i += 2) {
            nxt[i / 2] = i + 1 < level.length ? MerkleProofLib.hashPair(level[i], level[i + 1]) : level[i];
        }
    }
}
