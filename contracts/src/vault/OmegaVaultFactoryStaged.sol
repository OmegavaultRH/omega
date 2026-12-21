// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "./IPQVerifier.sol";
import {OmegaVault} from "./OmegaVault.sol";
import {OmegaVaultTypes as T} from "./OmegaVaultTypes.sol";
import {OmegaPQKeyCheck} from "./OmegaPQKeyCheck.sol";

/// @title OmegaVaultFactoryStaged
/// @notice Deploys the same immutable OmegaVault as OmegaVaultFactory (unchanged bytecode, same CREATE2 salt and init code
///         derivation, same registry and VaultCreated event), but checks the two ML-DSA-65 proofs of possession in two
///         separate transactions, so that no single transaction needs two ML-DSA-65 verifications. Built for chains with a
///         per-transaction gas cap (Base: 2^24 = 16,777,216 gas, EIP-7825) below the ~18.6M gas of a one-transaction
///         creation. No owner, no admin, no fees.
/// @dev Protocol (docs/multichain/base-vaults-privacy.md, "Vault creation on Base: the staged factory"):
///      - The vault address is `predictVault(deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt)`: CREATE2 from this
///        factory with exactly the salt and init code hash OmegaVaultFactory uses. It commits to the verifier, this factory
///        (hence the chain's deployment), both key hashes, the recovery delay and the user salt.
///      - The creator is the account that sends both transactions (msg.sender). Each key signs the standard
///        OmegaKeyPossession digest of OmegaVaultTypes (EIP-712 domain: chain id + the predicted vault address) with
///        `challengeHash = stagedChallengeHash(creator, challenge)`, so every signature binds the chain, this factory,
///        every vault parameter, its role, the client's random challenge AND the creator.
///      - `submitProof(p, role, proof)` checks one key's possession proof and records it in the creator's stage
///        `stageId(creator, p) = keccak256(abi.encode(creator, predictedVault, challenge))`. Either role may come first. The
///        call that records the second role deploys the vault in the same transaction and deletes the stage.
///      - A stage expires STAGE_TTL after its first proof (an expired stage counts as empty) and its creator can cancel it.
///      Security properties: nobody but the creator can add to, complete or cancel a stage (storage is keyed by
///      msg.sender and every signature binds the creator, so a proof copied from the mempool is useless to anyone
///      else); parameters cannot change between the steps (they are part of the stage id and of both signed digests);
///      a signature cannot be replayed into another vault, role, chain, factory or creator (all in the digest); a vault
///      address cannot be squatted (it depends only on the configuration, and deploying it needs both keys' signatures
///      for that configuration). Funds sent to the predicted address before deployment can only ever be controlled by
///      that exact configuration. Degenerate ML-DSA-65 keys anyone can sign for are refused (OmegaPQKeyCheck, VR-03).
contract OmegaVaultFactoryStaged {
    /// @notice A stage expires this long after its first proof; its proofs then no longer count.
    uint64 public constant STAGE_TTL = 1 days;
    /// @notice EIP-712 type of the creator binding folded into the possession proofs' challengeHash.
    bytes32 public constant STAGED_CHALLENGE_TYPEHASH =
        keccak256("OmegaStagedVaultCreation(address creator,bytes32 challenge)");

    IPQVerifier public immutable verifier;

    mapping(address => bool) public isVault;
    address[] internal _vaults;

    /// @notice The vault configuration and the client's random challenge, identical in both steps.
    struct VaultParams {
        bytes32 deviceKeyHash; // keccak256(initial device ML-DSA-65 public key)
        bytes32 recoveryKeyHash; // keccak256(recovery ML-DSA-65 public key)
        bytes32 challenge; // client-chosen random, non-zero, the same in both proofs
        uint64 recoveryDelay;
        bytes32 userSalt;
    }

    struct Stage {
        uint64 startedAt; // timestamp of the first proof of this stage (0 = empty)
        uint8 provenRoles; // bit (1 << role): ROLE_DEVICE = 2, ROLE_RECOVERY = 4
    }

    mapping(bytes32 => Stage) internal _stages;

    uint64 internal constant MIN_RECOVERY_DELAY = 0; // == OmegaVault.MIN_RECOVERY_DELAY (asserted in the tests)
    uint64 internal constant MAX_RECOVERY_DELAY = 90 days; // == OmegaVault.MAX_RECOVERY_DELAY (asserted in the tests)
    uint8 internal constant BOTH = uint8((1 << T.ROLE_DEVICE) | (1 << T.ROLE_RECOVERY));

    event KeyProven(
        bytes32 indexed stageId, address indexed creator, address indexed vault, uint8 role, uint64 expiresAt
    );
    event StageCancelled(bytes32 indexed stageId, address indexed creator, address indexed vault);
    event VaultCreated(
        address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay
    );

    error MalformedPublicKey();
    error MalformedSignature();
    error InvalidSignature();
    error NonCanonical();
    error DeployFailed();
    error DegeneratePublicKey();
    error InvalidRole();
    error KeyMismatch();
    error InvalidParams();
    error AlreadyDeployed();
    error AlreadyProven();
    error NoStage();

    constructor(IPQVerifier verifier_) {
        if (address(verifier_).code.length == 0) revert NonCanonical();
        verifier = verifier_;
    }

    // =====================================================================================
    // Creation
    // =====================================================================================

    /// @notice Checks the possession proof of the `role` key (ROLE_DEVICE or ROLE_RECOVERY) for the vault `p` describes,
    ///         created by msg.sender, and records it. The call that completes both roles deploys the vault.
    /// @param proof The full public key of that role (must hash to the key hash in `p`) and its ML-DSA-65 signature over
    ///        `possessionDigest(msg.sender, p, role)`.
    /// @return vault The deployed vault, or address(0) while the other role is still missing.
    function submitProof(VaultParams calldata p, uint8 role, T.KeyProof calldata proof)
        external
        returns (address vault)
    {
        if (role != T.ROLE_DEVICE && role != T.ROLE_RECOVERY) revert InvalidRole();
        address predicted = predictVault(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt);
        if (predicted.code.length != 0) revert AlreadyDeployed();
        bytes32 id = _stageId(msg.sender, predicted, p.challenge);
        Stage memory s = _live(_stages[id]);
        uint8 bit = uint8(1 << role);
        if (s.provenRoles & bit != 0) revert AlreadyProven();
        _verifyPossession(predicted, p, role, proof);

        if (s.startedAt == 0) s.startedAt = uint64(block.timestamp);
        s.provenRoles |= bit;
        emit KeyProven(id, msg.sender, predicted, role, s.startedAt + STAGE_TTL);
        if (s.provenRoles != BOTH) {
            _stages[id] = s;
            return address(0);
        }
        delete _stages[id];
        vault = _deploy(p);
        if (vault != predicted) revert DeployFailed();
    }

    /// @notice Deletes msg.sender's stage for `p` (both recorded proofs are dropped).
    function cancelStage(VaultParams calldata p) external {
        address predicted = predictVault(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt);
        bytes32 id = _stageId(msg.sender, predicted, p.challenge);
        if (_stages[id].startedAt == 0) revert NoStage();
        delete _stages[id];
        emit StageCancelled(id, msg.sender, predicted);
    }

    // =====================================================================================
    // Views (what a client needs to sign and to follow a stage)
    // =====================================================================================

    function predictVault(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, uint64 recoveryDelay, bytes32 userSalt)
        public
        view
        returns (address)
    {
        (bytes32 salt, bytes32 initHash) = _saltAndInitHash(deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt);
        return _computeAddress(salt, initHash);
    }

    /// @notice The challengeHash of the OmegaKeyPossession struct both keys sign: the EIP-712 hashStruct of
    ///         OmegaStagedVaultCreation(address creator, bytes32 challenge).
    function stagedChallengeHash(address creator, bytes32 challenge) public pure returns (bytes32) {
        return keccak256(abi.encode(STAGED_CHALLENGE_TYPEHASH, creator, challenge));
    }

    /// @notice The 32-byte message the `role` key signs (ML-DSA-65, context "OMEGA/PQVAULT/v1") for `creator`.
    function possessionDigest(address creator, VaultParams calldata p, uint8 role) external view returns (bytes32) {
        bytes32 keyHash = _checkParams(p, role);
        address predicted = predictVault(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt);
        return T.possessionDigest(predicted, role, keyHash, stagedChallengeHash(creator, p.challenge));
    }

    function stageId(address creator, VaultParams calldata p) external view returns (bytes32) {
        return _stageId(creator, predictVault(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt), p.challenge);
    }

    /// @return startedAt First-proof time of the live stage (0 if none or expired).
    /// @return provenRoles Bits (1 << role) proven in the live stage.
    /// @return expiresAt startedAt + STAGE_TTL (0 if none).
    function stageOf(address creator, VaultParams calldata p)
        external
        view
        returns (uint64 startedAt, uint8 provenRoles, uint64 expiresAt)
    {
        address predicted = predictVault(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt);
        Stage memory s = _live(_stages[_stageId(creator, predicted, p.challenge)]);
        return (s.startedAt, s.provenRoles, s.startedAt == 0 ? 0 : s.startedAt + STAGE_TTL);
    }

    function vaultCount() external view returns (uint256) {
        return _vaults.length;
    }

    function vaultAt(uint256 i) external view returns (address) {
        return _vaults[i];
    }

    // =====================================================================================
    // Internals
    // =====================================================================================

    /// @dev Everything OmegaVault's constructor would refuse is refused here, before any proof is recorded, so a
    ///      completed stage always deploys. Returns the key hash of `role`.
    function _checkParams(VaultParams calldata p, uint8 role) internal pure returns (bytes32) {
        if (p.challenge == 0) revert NonCanonical();
        if (
            p.deviceKeyHash == 0 || p.recoveryKeyHash == 0 || p.deviceKeyHash == p.recoveryKeyHash
                || p.recoveryDelay < MIN_RECOVERY_DELAY || p.recoveryDelay > MAX_RECOVERY_DELAY
        ) revert InvalidParams();
        if (role == T.ROLE_DEVICE) return p.deviceKeyHash;
        if (role == T.ROLE_RECOVERY) return p.recoveryKeyHash;
        revert InvalidRole();
    }

    /// @dev Role, parameters, key (length, VR-03, hash) and the ML-DSA-65 signature over the creator-bound digest.
    function _verifyPossession(address predicted, VaultParams calldata p, uint8 role, T.KeyProof calldata proof)
        internal
        view
    {
        bytes32 keyHash = _checkParams(p, role);
        if (_keyHash(proof.pubkey) != keyHash) revert KeyMismatch();
        if (proof.signature.length != 3309) revert MalformedSignature();
        bytes32 digest = T.possessionDigest(predicted, role, keyHash, stagedChallengeHash(msg.sender, p.challenge));
        if (!verifier.verify(proof.pubkey, abi.encodePacked(digest), proof.signature)) revert InvalidSignature();
    }

    function _deploy(VaultParams calldata p) internal returns (address vault) {
        bytes32 salt = keccak256(abi.encode(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt));
        vault = address(new OmegaVault{salt: salt}(verifier, p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay));
        isVault[vault] = true;
        _vaults.push(vault);
        emit VaultCreated(vault, p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay);
    }

    function _live(Stage storage st) internal view returns (Stage memory s) {
        s = st;
        if (s.startedAt != 0 && block.timestamp > uint256(s.startedAt) + STAGE_TTL) s = Stage(0, 0);
    }

    function _stageId(address creator, address predicted, bytes32 challenge) internal pure returns (bytes32) {
        return keccak256(abi.encode(creator, predicted, challenge));
    }

    /// @dev Also refuses degenerate ML-DSA-65 keys anyone can sign for (red-team VR-03).
    function _keyHash(bytes calldata pubkey) internal pure returns (bytes32) {
        if (pubkey.length != 1952) revert MalformedPublicKey();
        if (!OmegaPQKeyCheck.isAcceptable(pubkey)) revert DegeneratePublicKey();
        return keccak256(pubkey);
    }

    /// @dev Byte-for-byte the derivation of OmegaVaultFactory._saltAndInitHash.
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
}
