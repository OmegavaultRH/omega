// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "./IPQVerifier.sol";
import {OmegaPQKeyCheck} from "./OmegaPQKeyCheck.sol";
import {OmegaSafeERC20} from "./OmegaSafeERC20.sol";
import {OmegaVaultTypes as T} from "./OmegaVaultTypes.sol";

/// @dev Only the one ERC-721 call the vault makes (TRANSFER_NFT).
interface IOmegaERC721Transfer {
    function safeTransferFrom(address from, address to, uint256 tokenId) external;
}

/// @dev The three Uniswap v3 NonfungiblePositionManager calls LP_WITHDRAW makes, nothing else.
interface IOmegaV3PositionManager {
    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    function decreaseLiquidity(DecreaseLiquidityParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1);
    function collect(CollectParams calldata params) external payable returns (uint256 amount0, uint256 amount1);
    function burn(uint256 tokenId) external payable;
}

/// @title OmegaVault
/// @notice Non-custodial smart account whose every value-moving or authority-changing action requires
///         a post-quantum (ML-DSA-65 via `verifier`) signature from an active device key, or the
///         timelocked recovery key path. LOCAL PROTOTYPE — not reviewed, not deployed.
/// @dev Properties (see docs/threat-models/vault.md):
///      - No owner, no admin, no pause, no upgrade, no proxy, no delegatecall, no selfdestruct.
///      - `msg.sender` is never an authority. A classical (ECDSA) key alone can only deposit and
///        submit already-signed payloads.
///      - Single sequential nonce; device status checked at execution time.
///      - No internal balance accounting: the vault spends what it holds.
contract OmegaVault {
    using OmegaSafeERC20 for address;

    uint256 public constant PUBKEY_LENGTH = 1952; // ML-DSA-65
    uint256 public constant SIGNATURE_LENGTH = 3309; // ML-DSA-65
    /// @dev 0 = no waiting time (owner 2026-12-17): the recovery key then takes over at once, with no time for a
    ///      device to cancel. The user chooses this explicitly; 2+ days remains the recommended setting.
    uint64 public constant MIN_RECOVERY_DELAY = 0;
    uint64 public constant MAX_RECOVERY_DELAY = 90 days;
    uint8 internal constant STATUS_NONE = 0;
    uint8 internal constant STATUS_ACTIVE = 1;
    uint8 internal constant STATUS_REVOKED = 2;

    IPQVerifier public immutable verifier;
    address public immutable factory;

    /// @notice Next device-action nonce.
    uint256 public nonce;
    /// @notice Next recovery-request nonce (separate so device activity can't invalidate a recovery request).
    uint256 public recoveryNonce;
    /// @notice Incremented by a finalized recovery; devices of older epochs are inactive.
    uint64 public deviceEpoch;
    /// @notice Number of active devices in the current epoch.
    uint32 public activeDeviceCount;
    bytes32 public recoveryKeyHash;
    uint64 public recoveryDelay;

    struct Device {
        uint8 status;
        uint64 epoch;
    }

    mapping(bytes32 => Device) internal _devices;

    struct PendingRecovery {
        bytes32 newDeviceKeyHash;
        uint64 executeAfter; // 0 = none pending
    }

    PendingRecovery public pendingRecovery;

    /// @notice EXECUTE allowlist: target => selector => allowed.
    mapping(address => mapping(bytes4 => bool)) public callAllowed;

    uint256 private _lock = 1;

    // ---- events
    event Deposited(address indexed from, address indexed asset, uint256 amountSent, uint256 amountReceived);
    event Authorized(uint256 indexed nonce, uint8 indexed actionType, bytes32 indexed deviceKeyHash, bytes32 digest);
    event Transferred(address indexed asset, address indexed recipient, uint256 amount);
    event Approved(address indexed token, address indexed spender, uint256 amount);
    event Executed(address indexed target, bytes4 indexed selector, uint256 value, bytes32 dataHash);
    event DeviceEnrolled(bytes32 indexed keyHash, bytes32 challengeHash, uint64 epoch);
    event DeviceRevoked(bytes32 indexed keyHash);
    event CallPermissionSet(address indexed target, bytes4 indexed selector, bool allowed);
    event RecoveryInitiated(bytes32 indexed newDeviceKeyHash, uint64 executeAfter, uint256 recoveryNonce);
    event RecoveryCancelled(bytes32 indexed newDeviceKeyHash);
    event RecoveryFinalized(bytes32 indexed newDeviceKeyHash, uint64 newEpoch);
    event RecoveryKeyRotated(bytes32 indexed newRecoveryKeyHash, uint64 newDelay);
    event FeePaid(address indexed to, uint256 amount);
    event NftTransferred(address indexed token, address indexed recipient, uint256 indexed tokenId);
    event LiquidityWithdrawn(
        address indexed positionManager,
        uint256 indexed tokenId,
        address indexed recipient,
        uint128 liquidity,
        uint256 amount0,
        uint256 amount1,
        bool burned
    );
    /// @notice Informational only. `token` is msg.sender of onERC721Received; anyone can call the hook
    ///         with any arguments, so indexers MUST confirm custody with `token.ownerOf(tokenId)`.
    event NftReceived(address indexed token, address indexed operator, address indexed from, uint256 tokenId);

    // ---- errors
    error Reentrancy();
    error WrongActionType();
    error NonCanonical();
    error Expired();
    error BadNonce();
    error MalformedPublicKey();
    error MalformedSignature();
    error KeyMismatch();
    error DeviceNotActive();
    error InvalidSignature();
    error FeeTooHigh();
    error FeeTransferFailed();
    error InvalidRecipient();
    error NativeTransferFailed();
    error UnlimitedApproval();
    error CallNotAllowed();
    error ForbiddenTarget();
    error ForbiddenSelector();
    error CallFailed(bytes returnData);
    error KeyAlreadyKnown();
    error LastDevice();
    error InvalidKeyHash();
    error InvalidDelay();
    error RecoveryAlreadyPending();
    error NoPendingRecovery();
    error RecoveryNotReady();
    error NotAContract();
    error NotFungible();
    error AllowanceMismatch();
    error DegeneratePublicKey();
    error TermsMismatch();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @dev Deployed by OmegaVaultFactory after it checked proof of possession of both keys.
    constructor(IPQVerifier verifier_, bytes32 deviceKeyHash, bytes32 recoveryKeyHash_, uint64 recoveryDelay_) {
        if (address(verifier_) == address(0)) revert InvalidKeyHash();
        if (deviceKeyHash == bytes32(0) || recoveryKeyHash_ == bytes32(0) || deviceKeyHash == recoveryKeyHash_) {
            revert InvalidKeyHash();
        }
        if (recoveryDelay_ < MIN_RECOVERY_DELAY || recoveryDelay_ > MAX_RECOVERY_DELAY) revert InvalidDelay();
        verifier = verifier_;
        factory = msg.sender;
        recoveryKeyHash = recoveryKeyHash_;
        recoveryDelay = recoveryDelay_;
        _devices[deviceKeyHash] = Device(STATUS_ACTIVE, 0);
        activeDeviceCount = 1;
        emit DeviceEnrolled(deviceKeyHash, bytes32(0), 0);
    }

    // =====================================================================================
    // Deposits — anyone, including the user's classical wallet. Deposits grant no authority.
    // =====================================================================================

    receive() external payable {
        emit Deposited(msg.sender, address(0), msg.value, msg.value);
    }

    /// @notice Pulls `amount` of `token` from msg.sender (needs prior ERC-20 approval). Plain
    ///         `transfer` to the vault address works too. Emits the amount actually received.
    function depositERC20(address token, uint256 amount) external nonReentrant {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - before;
        emit Deposited(msg.sender, token, amount, received);
    }

    /// @notice ERC-721 receiver hook, so positions (Uniswap v3/v4 NFTs) can arrive via safeTransferFrom
    ///         or _safeMint. It returns the selector and emits an event; it changes NO other state.
    /// @dev Nothing here is trusted: msg.sender, `operator`, `from` and `tokenId` are caller-chosen and
    ///      grant no authority and create no accounting (the vault keeps no internal balances; it moves
    ///      what the token contract says it owns, and only through a device-signed TRANSFER_NFT).
    ///      Deliberately NOT `nonReentrant`: a position minted or returned during an allowlisted EXECUTE
    ///      (lock held) must still be accepted. That is safe because the hook writes no storage and
    ///      makes no calls.
    function onERC721Received(address operator, address from, uint256 tokenId, bytes calldata)
        external
        returns (bytes4)
    {
        emit NftReceived(msg.sender, operator, from, tokenId);
        return this.onERC721Received.selector;
    }

    // =====================================================================================
    // Device-authorized actions
    // =====================================================================================

    /// @notice TRANSFER: send native (asset = 0) or ERC-20 to `recipient`.
    function transfer(T.Action calldata a, T.Auth calldata auth) external nonReentrant {
        if (a.actionType != T.TRANSFER) revert WrongActionType();
        if (a.target != address(0) || a.dataHash != 0 || a.extra != 0) revert NonCanonical();
        if (a.recipient == address(0) || a.recipient == address(this)) revert InvalidRecipient();
        _authorize(a, auth);
        if (a.asset == address(0)) {
            (bool ok,) = a.recipient.call{value: a.amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            a.asset.safeTransfer(a.recipient, a.amount);
        }
        emit Transferred(a.asset, a.recipient, a.amount);
        _payFee(a, auth.fee);
    }

    /// @notice TRANSFER_NFT: send one ERC-721 token id (e.g. a Uniswap v3/v4 position) to `recipient`
    ///         with `safeTransferFrom(vault, recipient, tokenId)`. A contract recipient must accept it
    ///         via onERC721Received, otherwise the whole action (including the nonce) reverts.
    /// @dev a.asset = ERC-721 contract (≠ 0, ≠ vault, has code), a.amount = tokenId (any value, 0 is a
    ///      valid id), a.recipient = to (≠ 0, ≠ vault). target, dataHash, extra MUST be zero.
    function transferNft(T.Action calldata a, T.Auth calldata auth) external nonReentrant {
        if (a.actionType != T.TRANSFER_NFT) revert WrongActionType();
        if (
            a.asset == address(0) || a.asset == address(this) || a.target != address(0) || a.dataHash != 0
                || a.extra != 0
        ) {
            revert NonCanonical();
        }
        if (a.recipient == address(0) || a.recipient == address(this)) revert InvalidRecipient();
        if (a.asset.code.length == 0) revert NotAContract();
        _authorize(a, auth);
        IOmegaERC721Transfer(a.asset).safeTransferFrom(address(this), a.recipient, a.amount);
        emit NftTransferred(a.asset, a.recipient, a.amount);
        _payFee(a, auth.fee);
    }

    /// @notice LP_WITHDRAW: remove liquidity from / collect / burn a Uniswap v3 position NFT the vault holds, on
    ///         EXACTLY the terms the device signed (protected liquidity, docs/protected-liquidity.md).
    /// @dev a.asset = NonfungiblePositionManager (≠ 0, ≠ vault, has code), a.amount = tokenId,
    ///      a.recipient = collect recipient: the vault itself (tokens stay protected) or an explicit address. It may
    ///      not be 0 (the v3 NPM then keeps the tokens in itself, where anyone can take them with `sweepToken`) nor
    ///      the position manager. a.dataHash = lpTermsHash(p). target, extra MUST be zero.
    ///      decreaseLiquidity / collect / burn are also on the EXECUTE deny-list, so this decoded, signed-terms path
    ///      is the only way the vault calls them; the position itself leaves only via TRANSFER_NFT.
    ///      Calls run in a fixed order: decreaseLiquidity (if liquidity > 0), collect (if a cap is set), burn.
    function withdrawLiquidity(T.Action calldata a, T.Auth calldata auth, T.LpWithdraw calldata p)
        external
        nonReentrant
        returns (uint256 amount0, uint256 amount1)
    {
        if (a.actionType != T.LP_WITHDRAW) revert WrongActionType();
        if (a.asset == address(0) || a.asset == address(this) || a.target != address(0) || a.extra != 0) {
            revert NonCanonical();
        }
        if (a.recipient == address(0) || a.recipient == a.asset) revert InvalidRecipient();
        if (a.dataHash != T.lpTermsHash(p)) revert TermsMismatch();
        bool collect = p.amount0Max != 0 || p.amount1Max != 0;
        if (p.liquidity == 0) {
            if (p.amount0Min != 0 || p.amount1Min != 0 || p.deadline != 0 || (!collect && !p.burn)) {
                revert NonCanonical();
            }
        } else if (p.deadline == 0 || p.deadline > a.expiry) {
            revert NonCanonical();
        }
        if (a.asset.code.length == 0) revert NotAContract();
        _authorize(a, auth);
        IOmegaV3PositionManager npm = IOmegaV3PositionManager(a.asset);
        if (p.liquidity != 0) {
            npm.decreaseLiquidity(
                IOmegaV3PositionManager.DecreaseLiquidityParams(a.amount, p.liquidity, p.amount0Min, p.amount1Min, p.deadline)
            );
        }
        if (collect) {
            (amount0, amount1) =
                npm.collect(IOmegaV3PositionManager.CollectParams(a.amount, a.recipient, p.amount0Max, p.amount1Max));
        }
        if (p.burn) npm.burn(a.amount);
        emit LiquidityWithdrawn(a.asset, a.amount, a.recipient, p.liquidity, amount0, amount1, p.burn);
        _payFee(a, auth.fee);
    }

    /// @notice APPROVE: set an EXACT ERC-20 allowance (0 revokes). Unlimited approvals are refused.
    /// @dev ERC-20 only (red-team VR-02): `approve(address,uint256)` is also the ERC-721 selector, where
    ///      the amount is a token id. Two contract-level rules keep APPROVE an ERC-20 allowance:
    ///      1. a token that reports ERC-721 (0x80ac58cd) or ERC-1155 (0xd9b67a26) via a gas-bounded
    ///         ERC-165 probe is refused (`NotFungible`);
    ///      2. post-condition: afterwards `allowance(vault, spender)` must equal `amount` exactly
    ///         (`AllowanceMismatch`). This also catches hybrids without ERC-165 (ERC-404 style) that
    ///         treat small amounts as token ids, and tokens that silently ignore approve.
    ///      A plain ERC-721 without `allowance()` was already refused by the allowance pre-read.
    function approve(T.Action calldata a, T.Auth calldata auth) external nonReentrant {
        if (a.actionType != T.APPROVE) revert WrongActionType();
        if (a.asset == address(0) || a.target != address(0) || a.dataHash != 0 || a.extra != 0) {
            revert NonCanonical();
        }
        if (a.recipient == address(0) || a.recipient == address(this)) revert InvalidRecipient();
        if (a.amount == type(uint256).max) revert UnlimitedApproval();
        if (_supportsInterface(a.asset, 0x80ac58cd) || _supportsInterface(a.asset, 0xd9b67a26)) revert NotFungible();
        _authorize(a, auth);
        a.asset.forceApprove(a.recipient, a.amount);
        if (a.asset.allowance(address(this), a.recipient) != a.amount) revert AllowanceMismatch();
        emit Approved(a.asset, a.recipient, a.amount);
        _payFee(a, auth.fee);
    }

    /// @notice EXECUTE: CALL (never delegatecall) an allowlisted target+selector with signed calldata.
    /// @dev `a.amount` is the native value forwarded. `a.dataHash` must equal keccak256(data).
    function execute(T.Action calldata a, T.Auth calldata auth, bytes calldata data)
        external
        nonReentrant
        returns (bytes memory result)
    {
        if (a.actionType != T.EXECUTE) revert WrongActionType();
        if (a.asset != address(0) || a.recipient != address(0) || a.extra != 0) revert NonCanonical();
        if (data.length < 4) revert CallNotAllowed();
        if (keccak256(data) != a.dataHash) revert NonCanonical();
        bytes4 selector = bytes4(data[:4]);
        if (!callAllowed[a.target][selector]) revert CallNotAllowed();
        _authorize(a, auth);
        bool ok;
        (ok, result) = a.target.call{value: a.amount}(data);
        if (!ok) revert CallFailed(result);
        emit Executed(a.target, selector, a.amount, a.dataHash);
        _payFee(a, auth.fee);
    }

    /// @notice ENROLL_DEVICE: an active device approves a new device key, which must prove possession
    ///         by signing OmegaKeyPossession(ROLE_DEVICE, keyHash, challengeHash) for this vault/chain.
    /// @dev a.dataHash = keccak256(newDevice.pubkey); a.extra = pairing challenge hash (key-lifecycle §5).
    function enrollDevice(T.Action calldata a, T.Auth calldata auth, T.KeyProof calldata newDevice)
        external
        nonReentrant
    {
        if (a.actionType != T.ENROLL_DEVICE) revert WrongActionType();
        if (
            a.asset != address(0) || a.amount != 0 || a.recipient != address(0) || a.target != address(0)
                || a.extra == 0
        ) revert NonCanonical();
        bytes32 newKeyHash = _checkedNewKeyHash(newDevice.pubkey);
        if (newKeyHash != a.dataHash) revert KeyMismatch();
        if (newKeyHash == recoveryKeyHash) revert InvalidKeyHash();
        if (_devices[newKeyHash].status != STATUS_NONE) revert KeyAlreadyKnown();
        _authorize(a, auth);
        _verifyPossession(newDevice, T.ROLE_DEVICE, newKeyHash, a.extra);
        _devices[newKeyHash] = Device(STATUS_ACTIVE, deviceEpoch);
        activeDeviceCount += 1;
        emit DeviceEnrolled(newKeyHash, a.extra, deviceEpoch);
        _payFee(a, auth.fee);
    }

    /// @notice REVOKE_DEVICE: permanently revoke an active device (may be the signer itself).
    ///         The last active device cannot be revoked — use recovery to replace it.
    /// @dev a.dataHash = key hash to revoke.
    function revokeDevice(T.Action calldata a, T.Auth calldata auth) external nonReentrant {
        if (a.actionType != T.REVOKE_DEVICE) revert WrongActionType();
        if (
            a.asset != address(0) || a.amount != 0 || a.recipient != address(0) || a.target != address(0)
                || a.extra != 0
        ) revert NonCanonical();
        if (!isDeviceActive(a.dataHash)) revert DeviceNotActive();
        if (activeDeviceCount <= 1) revert LastDevice();
        _authorize(a, auth);
        _devices[a.dataHash].status = STATUS_REVOKED;
        activeDeviceCount -= 1;
        emit DeviceRevoked(a.dataHash);
        _payFee(a, auth.fee);
    }

    /// @notice SET_CALL_PERMISSION: allow (amount = 1) or disallow (amount = 0) target+selector for EXECUTE.
    /// @dev a.extra = bytes32(bytes4 selector), left-aligned, remaining bytes zero.
    function setCallPermission(T.Action calldata a, T.Auth calldata auth) external nonReentrant {
        if (a.actionType != T.SET_CALL_PERMISSION) revert WrongActionType();
        if (a.asset != address(0) || a.recipient != address(0) || a.dataHash != 0 || a.amount > 1) {
            revert NonCanonical();
        }
        bytes4 selector = bytes4(a.extra);
        if (bytes32(selector) != a.extra) revert NonCanonical();
        bool allow = a.amount == 1;
        if (allow) {
            if (a.target == address(this) || a.target == address(verifier) || a.target.code.length == 0) {
                revert ForbiddenTarget();
            }
            if (isForbiddenSelector(selector)) revert ForbiddenSelector();
        }
        _authorize(a, auth);
        callAllowed[a.target][selector] = allow;
        emit CallPermissionSet(a.target, selector, allow);
        _payFee(a, auth.fee);
    }

    /// @notice CANCEL_RECOVERY: any active device cancels a pending recovery.
    function cancelRecovery(T.Action calldata a, T.Auth calldata auth) external nonReentrant {
        if (a.actionType != T.CANCEL_RECOVERY) revert WrongActionType();
        if (
            a.asset != address(0) || a.amount != 0 || a.recipient != address(0) || a.target != address(0)
                || a.extra != 0
        ) revert NonCanonical();
        PendingRecovery memory p = pendingRecovery;
        if (p.executeAfter == 0) revert NoPendingRecovery();
        if (a.dataHash != p.newDeviceKeyHash) revert NonCanonical();
        _authorize(a, auth);
        delete pendingRecovery;
        emit RecoveryCancelled(p.newDeviceKeyHash);
        _payFee(a, auth.fee);
    }

    /// @notice ROTATE_RECOVERY: replace the recovery key (with proof of possession) and delay; clears
    ///         any pending recovery. a.dataHash = new recovery key hash, a.amount = new delay (seconds),
    ///         a.extra = challenge hash used in the possession proof.
    function rotateRecovery(T.Action calldata a, T.Auth calldata auth, T.KeyProof calldata newRecovery)
        external
        nonReentrant
    {
        if (a.actionType != T.ROTATE_RECOVERY) revert WrongActionType();
        if (a.asset != address(0) || a.recipient != address(0) || a.target != address(0) || a.extra == 0) {
            revert NonCanonical();
        }
        if (a.amount < MIN_RECOVERY_DELAY || a.amount > MAX_RECOVERY_DELAY) revert InvalidDelay();
        bytes32 newHash = _checkedNewKeyHash(newRecovery.pubkey);
        if (newHash != a.dataHash) revert KeyMismatch();
        if (_devices[newHash].status != STATUS_NONE) revert InvalidKeyHash();
        _authorize(a, auth);
        _verifyPossession(newRecovery, T.ROLE_RECOVERY, newHash, a.extra);
        recoveryKeyHash = newHash;
        recoveryDelay = uint64(a.amount);
        if (pendingRecovery.executeAfter != 0) {
            emit RecoveryCancelled(pendingRecovery.newDeviceKeyHash);
            delete pendingRecovery;
        }
        emit RecoveryKeyRotated(newHash, uint64(a.amount));
        _payFee(a, auth.fee);
    }

    // =====================================================================================
    // Recovery path (separately generated PQ recovery key + timelock)
    // =====================================================================================

    /// @notice Start recovery: signed by the recovery key; the new device proves possession.
    ///         Anyone may submit. Executable after `recoveryDelay`; any active device can cancel.
    function initiateRecovery(
        T.RecoveryRequest calldata r,
        T.KeyProof calldata recovery,
        T.KeyProof calldata newDevice
    ) external nonReentrant {
        if (pendingRecovery.executeAfter != 0) revert RecoveryAlreadyPending();
        if (block.timestamp > r.expiry) revert Expired();
        if (r.recoveryNonce != recoveryNonce) revert BadNonce();
        if (r.challengeHash == 0) revert NonCanonical();
        bytes32 rk = _checkedKeyHash(recovery.pubkey);
        if (rk != recoveryKeyHash) revert KeyMismatch();
        if (recovery.signature.length != SIGNATURE_LENGTH) revert MalformedSignature();
        bytes32 newKeyHash = _checkedNewKeyHash(newDevice.pubkey);
        if (newKeyHash != r.newDeviceKeyHash) revert KeyMismatch();
        if (newKeyHash == rk || _devices[newKeyHash].status != STATUS_NONE) revert KeyAlreadyKnown();
        recoveryNonce = r.recoveryNonce + 1;
        bytes32 digest = T.recoveryDigest(address(this), rk, r);
        if (!verifier.verify(recovery.pubkey, abi.encodePacked(digest), recovery.signature)) {
            revert InvalidSignature();
        }
        _verifyPossession(newDevice, T.ROLE_DEVICE, newKeyHash, r.challengeHash);
        uint64 executeAfter = uint64(block.timestamp) + recoveryDelay;
        pendingRecovery = PendingRecovery(newKeyHash, executeAfter);
        emit RecoveryInitiated(newKeyHash, executeAfter, r.recoveryNonce);
    }

    /// @notice After the delay, anyone finalizes: ALL previous devices become inactive (epoch bump)
    ///         and the new device is enrolled. Pending device-signed payloads from old devices die.
    function finalizeRecovery() external nonReentrant {
        PendingRecovery memory p = pendingRecovery;
        if (p.executeAfter == 0) revert NoPendingRecovery();
        if (block.timestamp < p.executeAfter) revert RecoveryNotReady();
        if (_devices[p.newDeviceKeyHash].status != STATUS_NONE) revert KeyAlreadyKnown();
        delete pendingRecovery;
        uint64 newEpoch = deviceEpoch + 1;
        deviceEpoch = newEpoch;
        _devices[p.newDeviceKeyHash] = Device(STATUS_ACTIVE, newEpoch);
        activeDeviceCount = 1;
        emit RecoveryFinalized(p.newDeviceKeyHash, newEpoch);
        emit DeviceEnrolled(p.newDeviceKeyHash, bytes32(0), newEpoch);
    }

    // =====================================================================================
    // Views
    // =====================================================================================

    function isDeviceActive(bytes32 keyHash) public view returns (bool) {
        Device memory d = _devices[keyHash];
        return d.status == STATUS_ACTIVE && d.epoch == deviceEpoch;
    }

    /// @return status 0 unknown, 1 active-in-some-epoch, 2 revoked; and the epoch it was enrolled in.
    function deviceInfo(bytes32 keyHash) external view returns (uint8 status, uint64 epoch) {
        Device memory d = _devices[keyHash];
        return (d.status, d.epoch);
    }

    function domainSeparator() external view returns (bytes32) {
        return T.domainSeparator(address(this));
    }

    function actionDigest(T.Action calldata a) external view returns (bytes32) {
        return T.actionDigest(address(this), a);
    }

    function recoveryDigest(T.RecoveryRequest calldata r) external view returns (bytes32) {
        return T.recoveryDigest(address(this), recoveryKeyHash, r);
    }

    function possessionDigest(uint8 role, bytes32 keyHash, bytes32 challengeHash) external view returns (bytes32) {
        return T.possessionDigest(address(this), role, keyHash, challengeHash);
    }

    /// @notice Selectors that can never be allowlisted for EXECUTE: approvals must go through the
    ///         exact-amount APPROVE action, ERC-20/native movements through TRANSFER and ERC-721
    ///         movements through TRANSFER_NFT, each with its own decoded review screen.
    /// @dev ERC-721 rules (TRANSFER_NFT, type 9):
    ///      - `transferFrom(address,address,uint256)` 0x23b872dd has the SAME selector in ERC-20 and
    ///        ERC-721. It stays forbidden for both: for an ERC-721 it would move a position without the
    ///        receiver check, and the allowlist is keyed on selector, not on token standard, so it
    ///        cannot be allowed for one and refused for the other.
    ///      - Both ERC-721 `safeTransferFrom` overloads (0x42842e0e, 0xb88d4fde) are forbidden, so a
    ///        position leaves only through TRANSFER_NFT.
    ///      - `multicall(bytes[])` 0xac9650d8 is forbidden: Uniswap v3 NonfungiblePositionManager and
    ///        v4 PositionManager self-delegatecall in multicall, so an allowlisted multicall on a position
    ///        manager could wrap any forbidden call above with msg.sender = vault.
    ///      - `approve` 0x095ea7b3 and `setApprovalForAll` 0xa22cb465 are shared with / specific to
    ///        ERC-721 and were already forbidden.
    ///      - Uniswap v3 position exits `decreaseLiquidity` 0x0c49ccbe, `collect` 0xfc6f7865 and `burn(uint256)`
    ///        0x42966c68 are forbidden (LP_WITHDRAW, type 10): they run only with decoded, signed terms and a
    ///        recipient rule, never as opaque EXECUTE calldata. `burn(uint256)` is also the ERC-20 burnable
    ///        selector; destroying vault tokens through EXECUTE is refused with it.
    ///      - Red-team RT2-V-01 added the no-approval exits of Robinhood Chain itself (aeWETH `withdrawTo`, the L2
    ///        gateway router's `outboundTransfer`, ArbSys `withdrawEth` / `sendTxToL1`: bridge out through the Omega
    ///        canonical-withdraw wrapper, whose selectors differ), and ERC-6909 / ERC-223 transfer primitives.
    ///      - Red-team VR-01 added the ERC-1155 / ERC-777 / ERC-677 / ERC-1363 transfer and approval
    ///        primitives, `increaseApproval`, the SwapRouter02 `multicall` overloads, Permit2 `permit`
    ///        and the zero selector.
    ///      A selector denylist is not a complete guarantee: an allowlisted target with its own custom
    ///      batching or "transfer on behalf" function can still move assets. Allowlisting is itself a
    ///      device-signed SET_CALL_PERMISSION, and the review screen must treat it as granting that power.
    function isForbiddenSelector(bytes4 s) public pure returns (bool) {
        return s == 0x095ea7b3 // approve(address,uint256)
            || s == 0x39509351 // increaseAllowance(address,uint256)
            || s == 0xa22cb465 // setApprovalForAll(address,bool)
            || s == 0xd505accf // permit(address,address,uint256,uint256,uint8,bytes32,bytes32) EIP-2612
            || s == 0x8fcbaf0c // permit(...,bool,...) DAI-style
            || s == 0x87517c45 // Permit2 approve(address,address,uint160,uint48)
            || s == 0x23b872dd // transferFrom(address,address,uint256) — ERC-20 and ERC-721 (same selector)
            || s == 0xa9059cbb // transfer(address,uint256)
            || s == 0x42842e0e // ERC-721 safeTransferFrom(address,address,uint256)
            || s == 0xb88d4fde // ERC-721 safeTransferFrom(address,address,uint256,bytes)
            || s == 0xac9650d8 // multicall(bytes[]) (self-delegatecall on Uniswap position managers)
            // ---- red-team VR-01: token-standard transfer / approval primitives and batching wrappers
            || s == 0xf242432a // ERC-1155 safeTransferFrom(address,address,uint256,uint256,bytes)
            || s == 0x2eb2c2d6 // ERC-1155 safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)
            || s == 0x9bd9bbc6 // ERC-777 send(address,uint256,bytes)
            || s == 0x62ad1b83 // ERC-777 operatorSend(address,address,uint256,bytes,bytes)
            || s == 0x959b8c3f // ERC-777 authorizeOperator(address) — an unlimited operator approval
            || s == 0x4000aea0 // ERC-677 / ERC-1363 transferAndCall(address,uint256,bytes)
            || s == 0x1296ee62 // ERC-1363 transferAndCall(address,uint256)
            || s == 0xd8fbe994 // ERC-1363 transferFromAndCall(address,address,uint256)
            || s == 0xc1d34b89 // ERC-1363 transferFromAndCall(address,address,uint256,bytes)
            || s == 0x3177029f // ERC-1363 approveAndCall(address,uint256)
            || s == 0xcae9ca51 // approveAndCall(address,uint256,bytes)
            || s == 0xd73dd623 // increaseApproval(address,uint256) (older ERC-20s)
            || s == 0x5ae401dc // multicall(uint256,bytes[]) (SwapRouter02 self-delegatecall)
            || s == 0x1f0464d1 // multicall(bytes32,bytes[]) (SwapRouter02 self-delegatecall)
            || s == 0x2b67b570 // Permit2 permit(address,PermitSingle,bytes)
            || s == 0x2a2d80d1 // Permit2 permit(address,PermitBatch,bytes)
            || s == 0x00000000 // zero selector: fallback-routed calls; clients refuse it too (VR-05)
            // ---- protected liquidity (LP_WITHDRAW, type 10): v3 position exits only with signed terms
            || s == 0x0c49ccbe // decreaseLiquidity((uint256,uint128,uint256,uint256,uint256))
            || s == 0xfc6f7865 // collect((uint256,address,uint128,uint128))
            || s == 0x42966c68 // burn(uint256) (v3 NPM position burn; also ERC-20 burnable)
            // ---- red-team RT2-V-01: exits that debit msg.sender with NO approval (= transfer), and ERC-6909 / ERC-223
            || s == 0x205c2878 // withdrawTo(address,uint256) (aeWETH, the WETH on Robinhood Chain / Arbitrum)
            || s == 0x7b3a3c8b // L2GatewayRouter outboundTransfer(address,address,uint256,bytes) (bridgeBurn)
            || s == 0xd2ce7d65 // outboundTransfer(address,address,uint256,uint256,uint256,bytes)
            || s == 0x25e16063 // ArbSys withdrawEth(address) (0x64 has code 0xfe, so it passes the code check)
            || s == 0x928c169a // ArbSys sendTxToL1(address,bytes)
            || s == 0x095bcdb6 // ERC-6909 transfer(address,uint256,uint256) (Uniswap v4 PoolManager claims)
            || s == 0xfe99049a // ERC-6909 transferFrom(address,address,uint256,uint256)
            || s == 0x426a8493 // ERC-6909 approve(address,uint256,uint256)
            || s == 0x558a7297 // ERC-6909 setOperator(address,bool)
            || s == 0xbe45fd62; // ERC-223 transfer(address,uint256,bytes)
    }

    // =====================================================================================
    // Internals
    // =====================================================================================

    function _checkedKeyHash(bytes calldata pubkey) internal pure returns (bytes32) {
        if (pubkey.length != PUBKEY_LENGTH) revert MalformedPublicKey();
        return keccak256(pubkey);
    }

    /// @dev For a key that is being ADDED (device or recovery): also refuses degenerate ML-DSA-65 keys
    ///      that anyone can sign for (red-team VR-03, OmegaPQKeyCheck). Keys already in the vault were
    ///      checked when they were added, so per-action authorization does not repeat the check.
    function _checkedNewKeyHash(bytes calldata pubkey) internal pure returns (bytes32) {
        bytes32 kh = _checkedKeyHash(pubkey);
        if (!OmegaPQKeyCheck.isAcceptable(pubkey)) revert DegeneratePublicKey();
        return kh;
    }

    /// @dev ERC-165 probe with a 30,000 gas cap that reads at most 32 bytes of return data (no
    ///      return-bomb copy). False on revert, on no code, on short data or on any word other than 1.
    function _supportsInterface(address token, bytes4 interfaceId) internal view returns (bool yes) {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, shl(224, 0x01ffc9a7))
            mstore(add(ptr, 4), interfaceId)
            mstore(0x00, 0)
            let ok := staticcall(30000, token, ptr, 0x24, 0x00, 0x20)
            yes := and(ok, and(gt(returndatasize(), 0x1f), eq(mload(0x00), 1)))
        }
    }

    /// @dev Checks, then consumes the nonce, then verifies. Reverts on any failure (state rolls back).
    function _authorize(T.Action calldata a, T.Auth calldata auth) internal {
        if (block.timestamp > a.expiry) revert Expired();
        if (a.nonce != nonce) revert BadNonce();
        if (auth.fee > a.maxFee) revert FeeTooHigh();
        bytes32 kh = _checkedKeyHash(auth.pubkey);
        if (auth.signature.length != SIGNATURE_LENGTH) revert MalformedSignature();
        if (kh != a.deviceKeyHash) revert KeyMismatch();
        if (!isDeviceActive(kh)) revert DeviceNotActive();
        nonce = a.nonce + 1;
        bytes32 digest = T.actionDigest(address(this), a);
        if (!verifier.verify(auth.pubkey, abi.encodePacked(digest), auth.signature)) revert InvalidSignature();
        emit Authorized(a.nonce, a.actionType, kh, digest);
    }

    function _verifyPossession(T.KeyProof calldata p, uint8 role, bytes32 keyHash, bytes32 challengeHash)
        internal
        view
    {
        if (p.signature.length != SIGNATURE_LENGTH) revert MalformedSignature();
        bytes32 digest = T.possessionDigest(address(this), role, keyHash, challengeHash);
        if (!verifier.verify(p.pubkey, abi.encodePacked(digest), p.signature)) revert InvalidSignature();
    }

    function _payFee(T.Action calldata a, uint256 fee) internal {
        if (fee == 0) return;
        address to = a.feeRecipient == address(0) ? msg.sender : a.feeRecipient;
        (bool ok,) = to.call{value: fee}("");
        if (!ok) revert FeeTransferFailed();
        emit FeePaid(to, fee);
    }
}
