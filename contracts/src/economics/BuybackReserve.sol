// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {AllocationSink} from "./lib/AllocationSink.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";

/// @title BuybackReserve — the 40% HoodLock bucket, per asset.
/// @notice Funds here can leave ONLY to the bound BuybackExecutor, which can only use them to buy
///         $LOCK and deliver it to the BurnVerifier (or, if the reserved asset is $LOCK itself, send
///         it straight to the BurnVerifier). If no market or execution is available the funds simply
///         stay reserved. There is no other exit.
contract BuybackReserve is AllocationSink, ReentrancyGuard {
    using AssetTransfer for address;

    address public executor;
    mapping(address asset => uint256) public totalReleased;

    event ExecutorBound(address indexed executor);
    event ReserveReleased(address indexed asset, uint256 amount, address indexed executor);

    error ExecutorAlreadyBound();
    error NotExecutor();
    error ZeroAmount();
    error ExceedsReserve(uint256 requested, uint256 available);
    error ExecutorNotBound();

    constructor(address admin) Roles(admin) {}

    function bindExecutor(address executor_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (executor != address(0)) revert ExecutorAlreadyBound();
        if (executor_ == address(0)) revert ZeroAddress();
        executor = executor_;
        emit ExecutorBound(executor_);
    }

    function reserved(address asset) external view returns (uint256) {
        return accounted[asset];
    }

    /// @notice Release `amount` of `asset` to the executor (msg.sender). Executor-only.
    function release(address asset, uint256 amount) external nonReentrant {
        if (msg.sender != executor) revert NotExecutor();
        if (amount == 0) revert ZeroAmount();
        uint256 avail = accounted[asset];
        if (amount > avail) revert ExceedsReserve(amount, avail);
        _debit(asset, amount);
        totalReleased[asset] += amount;
        emit ReserveReleased(asset, amount, msg.sender);
        asset.send(msg.sender, amount);
    }

    /// @dev No credit is accepted before the one-shot executor binding exists, so the only address that
    ///      can ever release reserve funds is fixed and public before any funds arrive. Red-team RT-03.
    function _onCredit(address, uint256) internal view override {
        if (executor == address(0)) revert ExecutorNotBound();
    }
}
