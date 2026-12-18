// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IPQVerifier
/// @notice Post-quantum signature verifier used by OMEGA vaults.
/// @dev Implementations MUST be pure functions of their inputs (no state reads that an admin could
///      change), MUST return false (not revert) for malformed inputs of the right ABI shape, and
///      MUST implement a standardized scheme. The production candidate is ML-DSA-65 (FIPS 204, pure
///      mode) with context string "OMEGA/PQVAULT/v1"; see docs/adr/ADR-001-pq-vault.md.
interface IPQVerifier {
    /// @return True iff `signature` is a valid signature by `pubkey` over `message`.
    function verify(bytes calldata pubkey, bytes calldata message, bytes calldata signature)
        external
        view
        returns (bool);
}
