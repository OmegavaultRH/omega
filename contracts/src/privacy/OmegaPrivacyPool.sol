// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  Proofs: PLONK over the public Hermez Powers of Tau (no circuit-specific setup; circuits/scripts/build.sh).
// =====================================================================================================

import {PrivacyPoolBase} from "./PrivacyPoolBase.sol";
import {IFeeSink} from "./interfaces/IFeeSink.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier} from "./interfaces/IPoseidon.sol";

/// @title OmegaPrivacyPool
/// @notice Privacy-Pools-style pool (0xbow v1 design): PLONK withdrawal proof of membership in the state tree
///         and the ASP association set, partial withdrawal with a change note, depositor ragequit by proof.
/// @dev Withdraw public signals: [newCommitment, nullifierHash, withdrawnValue, stateRoot, aspRoot, context].
///      Circuit revision 1: newCommitment is 0 for a full withdrawal proved with `skipChange` (no change leaf).
///      Ragequit public signals (circuit revision 2, red team RT2-P-07): [commitment, nullifierHash, value, label,
///      context]. The depositor proves knowledge of the note preimage; nullifier and secret never appear on chain.
contract OmegaPrivacyPool is PrivacyPoolBase {
    /// Domain of the ragequit proof's context. The context binds chain, pool, scope and the depositor (msg.sender).
    bytes32 public constant RAGEQUIT_CONTEXT_DOMAIN = keccak256("OMEGA_PRIVACY_POOL_RAGEQUIT_V1");

    IWithdrawVerifier public immutable VERIFIER;
    IRagequitVerifier public immutable RAGEQUIT_VERIFIER;

    constructor(
        address asset,
        uint256 vettingFeeBps,
        IFeeSink feeSink,
        address aspPostman,
        uint256 minDeposit,
        IPoseidon1 h1,
        IPoseidon2 h2,
        IPoseidon3 h3,
        IWithdrawVerifier verifier,
        IRagequitVerifier ragequitVerifier,
        address feeConfig
    ) PrivacyPoolBase(asset, vettingFeeBps, feeSink, aspPostman, minDeposit, h1, h2, h3, feeConfig) {
        if (address(verifier).code.length == 0 || address(ragequitVerifier).code.length == 0) revert InvalidConfig();
        VERIFIER = verifier;
        RAGEQUIT_VERIFIER = ragequitVerifier;
    }

    /// @param proof PLONK proof (snarkjs calldata order); pub = public signals, each < SNARK_SCALAR_FIELD.
    function withdraw(Withdrawal calldata w, uint256[24] calldata proof, uint256[6] calldata pub)
        external
        nonReentrant
    {
        for (uint256 i = 0; i < 6; ++i) _requireFieldElement(pub[i]);
        _checkWithdrawal(w, pub[0], pub[1], pub[2], pub[3], pub[4], pub[5]);
        if (!VERIFIER.verifyProof(proof, pub)) revert InvalidProof();
        _executeWithdrawal(w, pub[0], pub[1], pub[2]);
    }

    /// @notice context = keccak256(abi.encode(RAGEQUIT_CONTEXT_DOMAIN, chainid, pool, SCOPE, depositor)) mod r: public
    ///         signal 4 of a ragequit proof made for `depositor`. A ShieldedExit adapter is the depositor of the notes
    ///         it created, so proofs for `exitRagequit` use the adapter's address here.
    function ragequitContext(address depositor) public view returns (uint256) {
        return uint256(keccak256(abi.encode(RAGEQUIT_CONTEXT_DOMAIN, block.chainid, address(this), SCOPE, depositor)))
            % SNARK_SCALAR_FIELD;
    }

    /// @notice Original depositor exits a note (its deposit, or a change note of the same label) without the ASP.
    /// @dev Red team RT2-P-07: this used to take (value, label, nullifier, secret), so the calldata (even of a reverted
    ///      transaction) let anyone prove a withdrawal of an ASP-approved note first. Now the caller proves knowledge of
    ///      the preimage (circuit revision 2) and only commitment, nullifier hash, value and label become public.
    ///      The proof's context binds msg.sender, and only the label's depositor may call, so an observed proof cannot
    ///      be replayed by anyone else; the nullifier and secret never leave the depositor's device.
    ///      pub = [commitment, nullifierHash, value, label, context]. The value is paid to msg.sender.
    function ragequit(uint256[24] calldata proof, uint256[5] calldata pub) external nonReentrant {
        for (uint256 i = 0; i < 5; ++i) _requireFieldElement(pub[i]);
        _checkRagequit(pub[2], pub[3], pub[0], pub[1]);
        if (pub[4] != ragequitContext(msg.sender)) revert ContextMismatch();
        if (!RAGEQUIT_VERIFIER.verifyProof(proof, pub)) revert InvalidProof();
        _ragequit(pub[2], pub[3], pub[0], pub[1]);
    }
}
