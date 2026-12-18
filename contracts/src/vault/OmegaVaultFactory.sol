// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "./IPQVerifier.sol";
import {OmegaVault} from "./OmegaVault.sol";
import {OmegaVaultTypes as T} from "./OmegaVaultTypes.sol";
import {OmegaPQKeyCheck} from "./OmegaPQKeyCheck.sol";

/// @title OmegaVaultFactory
/// @notice Deploys immutable OmegaVaults with CREATE2 and keeps a registry. No owner, no admin, no fees.
/// @dev The vault address depends only on (factory, verifier, device key hash, recovery key hash,
///      recovery delay, user salt). Front-running a creation can only deploy the identical vault.
///      Before deploying, the factory requires proof of possession (ML-DSA-65 signature) of BOTH the
///      initial device key and the recovery key, bound to the predicted vault address and chain id,
///      so a vault can't be created around a key nobody holds. Degenerate ML-DSA-65 keys that ANYONE can
///      sign for (t1 dominated by small coefficients, red-team VR-03) are refused: for them a possession
///      proof proves nothing (OmegaPQKeyCheck). Funds sent to the predicted address
///      before deployment can only ever be controlled by that exact configuration.
contract OmegaVaultFactory {
    IPQVerifier public immutable verifier;

    mapping(address => bool) public isVault;
    address[] internal _vaults;

    struct CreateParams {
        T.KeyProof device; // initial device key + possession signature (ROLE_DEVICE)
        T.KeyProof recovery; // recovery key + possession signature (ROLE_RECOVERY)
        bytes32 challengeHash; // client-chosen random challenge hash used in both possession proofs
        uint64 recoveryDelay;
        bytes32 userSalt;
    }

    event VaultCreated(
        address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay
    );

    error MalformedPublicKey();
    error MalformedSignature();
    error InvalidSignature();
    error NonCanonical();
    error DeployFailed();
    error DegeneratePublicKey();

    constructor(IPQVerifier verifier_) {
        if (address(verifier_).code.length == 0) revert NonCanonical();
        verifier = verifier_;
    }

    function createVault(CreateParams calldata p) external returns (address vault) {
        if (p.challengeHash == 0) revert NonCanonical();
        bytes32 deviceKeyHash = _keyHash(p.device.pubkey);
        bytes32 recoveryKeyHash = _keyHash(p.recovery.pubkey);
        (bytes32 salt, bytes32 initHash) = _saltAndInitHash(deviceKeyHash, recoveryKeyHash, p.recoveryDelay, p.userSalt);
        address predicted = _computeAddress(salt, initHash);

        _verifyPossession(predicted, p.device, T.ROLE_DEVICE, deviceKeyHash, p.challengeHash);
        _verifyPossession(predicted, p.recovery, T.ROLE_RECOVERY, recoveryKeyHash, p.challengeHash);

        vault = address(new OmegaVault{salt: salt}(verifier, deviceKeyHash, recoveryKeyHash, p.recoveryDelay));
        if (vault != predicted) revert DeployFailed();
        isVault[vault] = true;
        _vaults.push(vault);
        emit VaultCreated(vault, deviceKeyHash, recoveryKeyHash, p.recoveryDelay);
    }

    function predictVault(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, uint64 recoveryDelay, bytes32 userSalt)
        external
        view
        returns (address)
    {
        (bytes32 salt, bytes32 initHash) = _saltAndInitHash(deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt);
        return _computeAddress(salt, initHash);
    }

    function vaultCount() external view returns (uint256) {
        return _vaults.length;
    }

    function vaultAt(uint256 i) external view returns (address) {
        return _vaults[i];
    }

    /// @dev Also refuses degenerate ML-DSA-65 keys anyone can sign for (red-team VR-03): for such a
    ///      key the proof of possession below proves nothing (OmegaPQKeyCheck).
    function _keyHash(bytes calldata pubkey) internal pure returns (bytes32) {
        if (pubkey.length != 1952) revert MalformedPublicKey();
        if (!OmegaPQKeyCheck.isAcceptable(pubkey)) revert DegeneratePublicKey();
        return keccak256(pubkey);
    }

    function _saltAndInitHash(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, uint64 recoveryDelay, bytes32 userSalt)
        internal
        view
        returns (bytes32 salt, bytes32 initHash)
    {
        salt = keccak256(abi.encode(deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt));
        initHash = keccak256(
            abi.encodePacked(
                type(OmegaVault).creationCode, abi.encode(verifier, deviceKeyHash, recoveryKeyHash, recoveryDelay)
            )
        );
    }

    function _computeAddress(bytes32 salt, bytes32 initHash) internal view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
    }

    function _verifyPossession(
        address predicted,
        T.KeyProof calldata k,
        uint8 role,
        bytes32 keyHash,
        bytes32 challengeHash
    ) internal view {
        if (k.signature.length != 3309) revert MalformedSignature();
        bytes32 digest = T.possessionDigest(predicted, role, keyHash, challengeHash);
        if (!verifier.verify(k.pubkey, abi.encodePacked(digest), k.signature)) revert InvalidSignature();
    }
}
