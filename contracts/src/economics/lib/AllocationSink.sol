// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./Roles.sol";
import {Economics} from "./Economics.sol";
import {AssetTransfer} from "./AssetTransfer.sol";
import {IAllocationSink} from "../interfaces/IAllocationSink.sol";

/// @title AllocationSink — common base for the three bucket contracts.
/// @notice Each bucket keeps its own `accounted[asset]` liability. A credit is only accepted from the
///         bound router and only if the bucket's real balance covers accounted + amount, so a bucket
///         can never record value it does not hold. Assets sent here outside the router are not
///         accounted and cannot be moved by anyone (there is no sweep function).
abstract contract AllocationSink is Roles, IAllocationSink {
    using AssetTransfer for address;

    address public router;

    /// @notice Assets currently held for this bucket's purpose.
    mapping(address asset => uint256) public accounted;
    /// @notice Lifetime credits from the router.
    mapping(address asset => uint256) public totalCredited;

    event RouterBound(address indexed router);
    event AllocationReceived(address indexed asset, uint256 amount, uint256 totalCredited);

    error RouterAlreadyBound();
    error NotRouter();
    error AllocationNotBacked(address asset, uint256 balance, uint256 required);
    error NativeValueMismatch(uint256 expected, uint256 value);

    /// @notice One-shot, irrevocable binding of the RevenueRouter.
    function bindRouter(address router_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (router != address(0)) revert RouterAlreadyBound();
        if (router_ == address(0)) revert ZeroAddress();
        router = router_;
        emit RouterBound(router_);
    }

    function onAllocation(address asset, uint256 amount) external payable {
        if (msg.sender != router) revert NotRouter();
        if (asset == Economics.NATIVE) {
            if (msg.value != amount) revert NativeValueMismatch(amount, msg.value);
        } else if (msg.value != 0) {
            revert NativeValueMismatch(0, msg.value);
        }
        uint256 required = accounted[asset] + amount;
        uint256 bal = asset.balanceOf(address(this));
        if (bal < required) revert AllocationNotBacked(asset, bal, required);
        accounted[asset] = required;
        totalCredited[asset] += amount;
        emit AllocationReceived(asset, amount, totalCredited[asset]);
        _onCredit(asset, amount);
    }

    function _onCredit(address asset, uint256 amount) internal virtual;

    function _debit(address asset, uint256 amount) internal {
        accounted[asset] -= amount;
    }
}
