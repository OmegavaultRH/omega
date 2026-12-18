// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  "Privacy Pool with post-quantum spend authorization" (PQ-SA). This is NOT a quantum-resistant pool:
//  the PLONK/BN254 proof (soundness) and classical note encryption are not post-quantum. See
//  docs/quantum-privacy-pools.md.
// =====================================================================================================

import {PrivacyPoolBase} from "./PrivacyPoolBase.sol";
import {IFeeSink} from "./interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "./interfaces/IPoolPQVerifier.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawPQVerifier} from "./interfaces/IPoseidon.sol";

/// @title QuantumAuthPrivacyPool (local prototype)
/// @notice Same pool, but every note commits a one-time ML-DSA public-key hash inside its precommitment:
///         precommitment = Poseidon(nullifier, secret, authKeyHash), authKeyHash = keccak256(pqPublicKey) mod r.
///         Every spend path (withdraw AND ragequit) requires a valid ML-DSA signature from that key over a
///         domain-separated message bound to chain id, pool, scope and the full withdrawal statement.
///         There is no classical-only path: ragequit also requires the PQ signature (plus msg.sender == depositor).
/// @dev Public signals: [newCommitment, nullifierHash, withdrawnValue, stateRoot, aspRoot, context, authKeyHash].
contract QuantumAuthPrivacyPool is PrivacyPoolBase {
    bytes32 public constant WITHDRAW_AUTH_DOMAIN = keccak256("OMEGA_QPP_WITHDRAW_AUTH_V0");
    bytes32 public constant RAGEQUIT_AUTH_DOMAIN = keccak256("OMEGA_QPP_RAGEQUIT_AUTH_V0");

    IWithdrawPQVerifier public immutable VERIFIER;
    IPoolPQVerifier public immutable PQ_VERIFIER;

    error AuthKeyMismatch();
    error PQAuthFailed();

    constructor(
        address asset,
        uint256 vettingFeeBps,
        IFeeSink feeSink,
        address aspPostman,
        uint256 minDeposit,
        IPoseidon1 h1,
        IPoseidon2 h2,
        IPoseidon3 h3,
        IWithdrawPQVerifier verifier,
        IPoolPQVerifier pqVerifier,
        address feeConfig
    ) PrivacyPoolBase(asset, vettingFeeBps, feeSink, aspPostman, minDeposit, h1, h2, h3, feeConfig) {
        if (address(verifier).code.length == 0 || address(pqVerifier).code.length == 0) revert InvalidConfig();
        VERIFIER = verifier;
        PQ_VERIFIER = pqVerifier;
    }

    function authKeyHashOf(bytes calldata pqPublicKey) public pure returns (uint256) {
        return uint256(keccak256(pqPublicKey)) % SNARK_SCALAR_FIELD;
    }

    /// @notice Message the note's ML-DSA key must sign to authorize a withdrawal.
    function withdrawAuthMessage(uint256[7] calldata pub) public view returns (bytes memory) {
        return abi.encode(WITHDRAW_AUTH_DOMAIN, block.chainid, address(this), SCOPE, pub);
    }

    /// @notice Message the note's ML-DSA key must sign to authorize a ragequit by `depositor`.
    function ragequitAuthMessage(uint256 value, uint256 label, uint256 nullifierHash, address depositor)
        public
        view
        returns (bytes memory)
    {
        return abi.encode(RAGEQUIT_AUTH_DOMAIN, block.chainid, address(this), SCOPE, value, label, nullifierHash, depositor);
    }

    function withdraw(
        Withdrawal calldata w,
        uint256[24] calldata proof,
        uint256[7] calldata pub,
        bytes calldata pqPublicKey,
        bytes calldata pqSignature
    ) external nonReentrant {
        for (uint256 i = 0; i < 7; ++i) _requireFieldElement(pub[i]);
        _checkWithdrawal(w, pub[0], pub[1], pub[2], pub[3], pub[4], pub[5]);
        if (authKeyHashOf(pqPublicKey) != pub[6]) revert AuthKeyMismatch();
        if (!PQ_VERIFIER.verify(pqPublicKey, withdrawAuthMessage(pub), pqSignature)) revert PQAuthFailed();
        if (!VERIFIER.verifyProof(proof, pub)) revert InvalidProof();
        _executeWithdrawal(w, pub[0], pub[1], pub[2]);
    }

    function ragequit(
        uint256 value,
        uint256 label,
        uint256 nullifier,
        uint256 secret,
        bytes calldata pqPublicKey,
        bytes calldata pqSignature
    ) external nonReentrant {
        uint256 nullifierHash = H1.poseidon([nullifier]);
        if (!PQ_VERIFIER.verify(pqPublicKey, ragequitAuthMessage(value, label, nullifierHash, msg.sender), pqSignature)) {
            revert PQAuthFailed();
        }
        // The revealed nullifier / secret cannot be reused by an observer: every withdrawal of this note also needs a
        // fresh ML-DSA signature from the note's one-time key (red team RT2-P-07 does not apply to this pool).
        _ragequit(value, label, _commitment(value, label, nullifier, secret, authKeyHashOf(pqPublicKey)), nullifierHash);
    }

    function _commitment(uint256 value, uint256 label, uint256 nullifier, uint256 secret, uint256 authKeyHash)
        private
        view
        returns (uint256)
    {
        return H3.poseidon([value, label, H3.poseidon([nullifier, secret, authKeyHash])]);
    }
}
