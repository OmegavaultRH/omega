// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IOmegaFeeConfig — the governed fee table read by Omega fee-taking adapters.
/// @notice Implemented by OmegaFeeConfig (contracts/src/economics/OmegaFeeConfig.sol), which enforces the 1% hard cap
///         and a timelock on increases. Products are keccak256 ids, e.g. keccak256("SWAP_STANDARD"),
///         keccak256("SWAP_STABLE").
interface IOmegaFeeConfig {
    function feeBps(bytes32 product) external view returns (uint16);
}
