// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice ABI of the circomlibjs-generated Poseidon contracts (see generated/PoseidonBytecode.sol).
interface IPoseidon1 {
    function poseidon(uint256[1] calldata input) external pure returns (uint256);
}

interface IPoseidon2 {
    function poseidon(uint256[2] calldata input) external pure returns (uint256);
}

interface IPoseidon3 {
    function poseidon(uint256[3] calldata input) external pure returns (uint256);
}

/// @notice ABI of the snarkjs-generated PLONK verifiers (see generated/): proof = uint256[24] in snarkjs
///         exportSolidityCallData order. The verifiers do not range-check public signals; the pools reject any
///         signal >= the BN254 scalar field before calling them.
interface IWithdrawVerifier {
    function verifyProof(uint256[24] calldata proof, uint256[6] calldata pub)
        external
        view
        returns (bool);
}

interface IWithdrawPQVerifier {
    function verifyProof(uint256[24] calldata proof, uint256[7] calldata pub)
        external
        view
        returns (bool);
}

/// @notice Classical pool ragequit verifier (circuit revision 2, red team RT2-P-07). Public signals:
///         [commitment, nullifierHash, value, label, context].
interface IRagequitVerifier {
    function verifyProof(uint256[24] calldata proof, uint256[5] calldata pub)
        external
        view
        returns (bool);
}
