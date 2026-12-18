// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Callback a privacy pool makes when a note is spent directly into an action ("shielded action").
/// @dev The pool transfers `amount` of `asset` (address(0) = native ETH) to the adapter, then calls this in the same
///      transaction. `data` is exactly the `Withdrawal.data` the spend proof's context commits to, so neither the
///      processor (relayer) nor a front-runner can change it. The adapter must use exactly `amount` and return
///      `IShieldedAction.onShieldedWithdraw.selector`; reverting undoes the whole withdrawal (the note is not spent).
interface IShieldedAction {
    function onShieldedWithdraw(address asset, uint256 amount, bytes calldata data) external returns (bytes4);
}

/// @notice The part of a privacy pool an adapter uses.
interface IShieldedPool {
    function ASSET() external view returns (address);
    function MIN_DEPOSIT() external view returns (uint256);
    function depositsOpen() external view returns (bool);
    function deposit(address asset, uint256 value, uint256 precommitment) external payable returns (uint256);
}

/// @notice Read-only view of the pool registry (PrivacyPoolRegistry.isRegistered).
interface IShieldedPoolRegistry {
    function isRegistered(address pool) external view returns (bool);
}

/// @notice Ragequit entry points of the pools (OmegaPrivacyPool / QuantumAuthPrivacyPool) and label inputs.
interface IShieldedRagequitPool {
    function SCOPE() external view returns (uint256);
    function depositNonce() external view returns (uint256);
    function ASSET() external view returns (address);
    /// OmegaPrivacyPool (circuit revision 2, red team RT2-P-07): PLONK proof (uint256[24]),
    /// pub = [commitment, nullifierHash, value, label, context].
    function ragequit(uint256[24] calldata proof, uint256[5] calldata pub) external;
    function ragequitContext(address depositor) external view returns (uint256);
    function ragequit(
        uint256 value,
        uint256 label,
        uint256 nullifier,
        uint256 secret,
        bytes calldata pqPublicKey,
        bytes calldata pqSignature
    ) external;
}
