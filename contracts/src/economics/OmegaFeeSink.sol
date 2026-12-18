// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {Economics} from "./lib/Economics.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {FeeCollector} from "./FeeCollector.sol";
import {IFeeSink} from "../privacy/interfaces/IFeeSink.sol";

/// @title OmegaFeeSink — ownerless buffer that hands aggregated fees to the FeeCollector.
/// @notice Some Omega fees arrive as plain transfers rather than through an adapter that can call
///         `FeeCollector.collect` itself: privacy-pool deposit fees (`IFeeSink.receivePoolFees`), shielded-action fees
///         (send / bridge relay margin, shielded-swap surcharge) and off-chain partner fees (bridge integrator fees).
///         They land here. Anyone may call `flush(asset)`, which deposits this contract's whole balance of `asset` into
///         the FeeCollector as ONE receipt under `PRODUCT_ID` (this contract must be that product's adapter). From there
///         the usual RevenueRouter 40 / 50 / 10 split applies.
///
///         - No owner, no admin, no sweep: the ONLY way value leaves is `flush` into the FeeCollector.
///         - Aggregation is deliberate: a receipt carries no payer and covers many fees, so fee receipts cannot be
///           used to time-link individual private actions.
///         - An asset the AssetRegistry does not list as a fee asset cannot be flushed (FeeCollector refuses it); it
///           stays here until the asset is listed. Native ETH uses address(0) or the Economics.NATIVE sentinel.
contract OmegaFeeSink is IFeeSink, ReentrancyGuard {
    using AssetTransfer for address;

    FeeCollector public immutable COLLECTOR;
    bytes32 public immutable PRODUCT_ID;
    uint256 public flushCount;

    event FeesReceived(address indexed asset, uint256 amount, address indexed from);
    event Flushed(address indexed asset, uint256 amount, bytes32 indexed receiptId, bytes32 key);

    error ZeroAddress();
    error NothingToFlush();
    error NativeMismatch();
    error ApprovalNotReset();

    constructor(FeeCollector collector, bytes32 productId) {
        if (address(collector) == address(0) || productId == bytes32(0)) revert ZeroAddress();
        COLLECTOR = collector;
        PRODUCT_ID = productId;
    }

    receive() external payable {
        emit FeesReceived(Economics.NATIVE, msg.value, msg.sender);
    }

    /// @inheritdoc IFeeSink
    /// @dev Privacy pools call this after transferring ERC-20 fees (or with msg.value for native). Record only.
    function receivePoolFees(address asset, uint256 amount) external payable {
        bool native = asset == address(0) || asset == Economics.NATIVE;
        if (native ? msg.value != amount : msg.value != 0) revert NativeMismatch();
        emit FeesReceived(native ? Economics.NATIVE : asset, amount, msg.sender);
    }

    /// @notice Deposit this contract's whole balance of `asset` into the FeeCollector (one receipt). Anyone.
    function flush(address asset) external nonReentrant returns (bytes32 key) {
        if (asset == address(0)) asset = Economics.NATIVE;
        uint256 amount = asset.balanceOf(address(this));
        if (amount == 0) revert NothingToFlush();
        uint256 n = ++flushCount;
        bytes32 receiptId = keccak256(abi.encode("OMEGA_FEE_SINK_V1", block.chainid, address(this), n));
        if (asset == Economics.NATIVE) {
            (key,) = COLLECTOR.collect{value: amount}(PRODUCT_ID, receiptId, asset, amount);
        } else {
            asset.safeApprove(address(COLLECTOR), amount);
            (key,) = COLLECTOR.collect(PRODUCT_ID, receiptId, asset, amount);
            // FeeCollector pulls exactly `amount`; reset defensively for USDT-style tokens.
            asset.safeApprove(address(COLLECTOR), 0);
        }
        emit Flushed(asset, amount, receiptId, key);
    }
}
