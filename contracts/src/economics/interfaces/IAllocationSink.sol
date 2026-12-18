// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Implemented by the three bucket contracts. Only the bound RevenueRouter may call it.
///         For ERC-20 the router transfers first, then calls; for native the value travels with the call.
interface IAllocationSink {
    function onAllocation(address asset, uint256 amount) external payable;
}
