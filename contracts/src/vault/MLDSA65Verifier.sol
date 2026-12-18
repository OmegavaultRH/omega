// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "./IPQVerifier.sol";
import {MLDSA65} from "./mldsa/MLDSA65.sol";

/// @title MLDSA65Verifier
/// @notice Pure-Solidity/Yul ML-DSA-65 verifier (FIPS 204, pure mode, ctx "OMEGA/PQVAULT/v1"). Drop-in
///         replacement for StylusMLDSAVerifier while Stylus activation is paused on Robinhood Chain.
///         OWN IMPLEMENTATION, UNAUDITED: it needs independent review before it protects real funds.
/// @dev Semantics (same as the Stylus program behind StylusMLDSAVerifier):
///      - pubkey must be exactly 1,952 bytes, signature exactly 3,309 bytes, message at most 1,024
///        bytes; anything else returns false.
///      - Any malformed encoding (hint indices not strictly increasing, hint counts decreasing or
///        above omega, non-zero padding, ||z|| out of range) returns false.
///      - It never reverts for well-formed ABI input, except by running out of gas. There is no
///        "verifier unavailable" state (unlike the Stylus adapter, which reverts on an outage).
///      - Immutable, no storage, no owner. `verify` is `pure` (stricter than the interface's `view`).
///      Gas per call is in the millions (see docs/pq-feasibility-report.md): callers must forward
///      enough gas; with too little gas the call reverts out-of-gas and the vault action reverts.
contract MLDSA65Verifier is IPQVerifier {
    uint256 public constant PUBKEY_LENGTH = 1952; // FIPS 204 Table 2
    uint256 public constant SIGNATURE_LENGTH = 3309; // FIPS 204 Table 2
    uint256 public constant MAX_MESSAGE_LENGTH = 1024; // same bound as the Stylus program
    uint8 public constant PARAMETER_SET = 65;
    bytes public constant CONTEXT = "OMEGA/PQVAULT/v1";

    /// @inheritdoc IPQVerifier
    function verify(bytes calldata pubkey, bytes calldata message, bytes calldata signature)
        external
        pure
        returns (bool)
    {
        if (
            pubkey.length != PUBKEY_LENGTH || signature.length != SIGNATURE_LENGTH
                || message.length > MAX_MESSAGE_LENGTH
        ) return false;
        return MLDSA65.verify(pubkey, message, signature, CONTEXT);
    }
}
