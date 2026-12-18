// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Post-quantum signature verifier (ML-DSA, FIPS 204) as provided by the vault track's Stylus verifier.
/// @dev PROVISIONAL shape, requested in docs/INTEGRATION_REQUESTS.md. If the vault track settles on a different
///      signature, an adapter implementing this interface is used; the pool itself does not change.
interface IPoolPQVerifier {
    /// @return ok true iff `signature` is a valid signature of `message` under `publicKey`.
    function verify(bytes calldata publicKey, bytes calldata message, bytes calldata signature)
        external
        view
        returns (bool ok);
}
