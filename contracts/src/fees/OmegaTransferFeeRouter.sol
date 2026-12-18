// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaFeeWrapperBase} from "./OmegaFeeWrapperBase.sol";
import {AssetTransfer} from "../economics/lib/AssetTransfer.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IERC20Like} from "../economics/interfaces/IERC20Like.sol";
import {IERC5564AnnouncerMin} from "./interfaces/IFeeWrapperExternals.sol";

/// @title OmegaTransferFeeRouter — sends through Omega with the Omega fee. LOCAL PROTOTYPE, not reviewed, not deployed.
/// @notice Two products of the governed fee table:
///           - PUBLIC_SEND (starting 0): `send` = take the fee, transfer the rest to `to`. While the rate is 0 the app
///             sends directly from the wallet and never uses this contract (cheaper, no approval).
///           - STEALTH_SEND (starting 0.10 %): `sendStealth` = take the fee, transfer the rest to a fresh ERC-5564
///             stealth address, then announce it through the ERC-5564 singleton announcer so the recipient's scanner
///             finds it. In the Announcement event `caller` = this router (msg.sender of `announce`); standard scanners,
///             including the Omega app scanner (packages/chain scanAnnouncementLogs), match on the announcer address, scheme id, the
///             stealth address and the view tag, never on `caller`. The metadata is built HERE from what the stealth
///             address actually received (byte 0 = view tag; with `announceAsset`, the ERC-5564 layout: 4-byte selector
///             0xeeeeeeee + native sentinel or 0xa9059cbb + token, then the 32-byte amount).
///         What stays public is unchanged from a direct stealth send: the sender's account sends the transaction.
contract OmegaTransferFeeRouter is OmegaFeeWrapperBase {
    using AssetTransfer for address;

    bytes32 public constant PUBLIC_SEND = keccak256("PUBLIC_SEND");
    bytes32 public constant STEALTH_SEND = keccak256("STEALTH_SEND");
    uint256 public constant STEALTH_SCHEME_ID = 1; // secp256k1 with view tags
    address internal constant NATIVE_SENTINEL = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    IERC5564AnnouncerMin public immutable ANNOUNCER;

    event SentViaOmega(bytes32 indexed product, address indexed from, address indexed to, address asset, uint256 grossAmount, uint256 delivered);

    error BadRecipient(address to);
    error BadEphemeralKey();
    error NothingDelivered();

    constructor(IOmegaFeeConfig feeConfig, address feeSink, IERC5564AnnouncerMin announcer)
        OmegaFeeWrapperBase(feeConfig, feeSink)
    {
        if (address(announcer).code.length == 0) revert InvalidConfig();
        ANNOUNCER = announcer;
    }

    function quoteFee(bytes32 product, uint256 amount) external view returns (uint256 fee, uint16 bps, uint256 net) {
        (fee, bps) = _quote(product, amount);
        net = amount - fee;
    }

    /// @notice Public send of `amount` (gross) of `asset` (address(0) = ETH, send msg.value = amount) to `to`.
    function send(address asset, uint256 amount, address to, uint16 maxFeeBps, uint64 deadline)
        external
        payable
        nonReentrant
        returns (uint256 delivered)
    {
        delivered = _send(PUBLIC_SEND, _norm(asset), amount, to, maxFeeBps, deadline);
    }

    /// @notice Stealth send: `amount` (gross) of `asset` to `stealthAddress`, then the ERC-5564 announcement.
    /// @param ephemeralPubKey compressed secp256k1 point (33 bytes, 0x02 / 0x03 prefix), as produced by the
    ///        packages/crypto generateStealthAddress.
    /// @param viewTag byte 0 of the announcement metadata.
    /// @param announceAsset also publish token and delivered amount in the metadata (ERC-5564 recommended layout).
    function sendStealth(
        address asset,
        uint256 amount,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bool announceAsset,
        uint16 maxFeeBps,
        uint64 deadline
    ) external payable nonReentrant returns (uint256 delivered) {
        if (ephemeralPubKey.length != 33 || (ephemeralPubKey[0] != 0x02 && ephemeralPubKey[0] != 0x03)) {
            revert BadEphemeralKey();
        }
        asset = _norm(asset);
        delivered = _send(STEALTH_SEND, asset, amount, stealthAddress, maxFeeBps, deadline);
        bytes memory metadata = !announceAsset
            ? abi.encodePacked(viewTag)
            : asset == NATIVE
                ? abi.encodePacked(viewTag, bytes4(0xeeeeeeee), NATIVE_SENTINEL, delivered)
                : abi.encodePacked(viewTag, bytes4(0xa9059cbb), asset, delivered);
        ANNOUNCER.announce(STEALTH_SCHEME_ID, stealthAddress, ephemeralPubKey, metadata);
    }

    function _send(bytes32 product, address asset, uint256 amount, address to, uint16 maxFeeBps, uint64 deadline)
        internal
        returns (uint256 delivered)
    {
        _checkDeadline(deadline);
        if (to == address(0) || to == address(this) || to == FEE_SINK) revert BadRecipient(to);
        if (amount == 0) revert ZeroAmount();
        uint16 bps = _rate(product, maxFeeBps);
        uint256 before_ = _before(asset);
        uint256 gross;
        if (asset == NATIVE) {
            if (msg.value != amount) revert NativeValueMismatch(amount, msg.value);
            gross = amount;
        } else {
            if (msg.value != 0) revert UnexpectedNative();
            gross = _pull(asset, amount);
        }
        uint256 net = gross - _takeFee(product, asset, gross, bps);
        if (net == 0) revert ZeroAmount();
        if (asset == NATIVE) {
            (bool ok,) = to.call{value: net}("");
            if (!ok) revert AssetTransfer.NativeTransferFailed(to);
            delivered = net;
        } else {
            uint256 b = IERC20Like(asset).balanceOf(to);
            asset.safeTransfer(to, net);
            delivered = IERC20Like(asset).balanceOf(to) - b;
            if (delivered == 0) revert NothingDelivered();
        }
        _assertUnchanged(asset, before_);
        emit SentViaOmega(product, msg.sender, to, asset, gross, delivered);
    }
}
