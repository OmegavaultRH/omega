// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "../../../src/vault/IPQVerifier.sol";

/// @title MockVerifier_TESTONLY
/// @notice TEST ONLY. NOT A SIGNATURE SCHEME. A keccak-based keyed MAC that stands in for ML-DSA-65 so
///         the vault's authorization logic can be tested in the EVM. Keys/signatures have the real
///         ML-DSA-65 lengths (1952 / 3309) so length handling is exercised.
///         pubkey    = 1952 pseudo-random bytes from keccak256(label, i) (any 1952-byte value works once
///                     registered; factory/vault refuse degenerate keys, see OmegaPQKeyCheck)
///         signature = keccak256("OMEGA_MOCK_PQ_TESTONLY", secret, message) || 3277 zero bytes
///         The secret is registered per key hash by the test harness. Real verification of ML-DSA-65 is
///         tested in contracts/stylus/mldsa-verifier (Rust) against NIST ACVP and noble vectors.
contract MockVerifier_TESTONLY is IPQVerifier {
    mapping(bytes32 => bytes32) public secretOf;

    function register(bytes calldata pubkey, bytes32 secret) external {
        secretOf[keccak256(pubkey)] = secret;
    }

    function verify(bytes calldata pubkey, bytes calldata message, bytes calldata signature)
        external
        view
        returns (bool)
    {
        if (pubkey.length != 1952 || signature.length != 3309) return false;
        bytes32 secret = secretOf[keccak256(pubkey)];
        if (secret == 0) return false;
        bytes32 tag = keccak256(abi.encode("OMEGA_MOCK_PQ_TESTONLY", secret, message));
        if (bytes32(signature[:32]) != tag) return false;
        for (uint256 i = 32; i < 3309; i += 32) {
            uint256 end = i + 32 > 3309 ? 3309 : i + 32;
            if (uint256(bytes32(signature[i:end])) != 0) return false; // canonical padding
        }
        return true;
    }
}
