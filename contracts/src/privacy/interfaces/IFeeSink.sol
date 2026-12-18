// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Minimal hook the privacy pool uses to hand over AGGREGATED protocol fees.
/// @dev The economics track implements the real FeeCollector; this interface intentionally carries no note,
///      label, depositor or nullifier information: only an asset and an aggregate amount.
///      For native assets the amount arrives as msg.value; for ERC-20 the tokens are transferred before the call.
interface IFeeSink {
    function receivePoolFees(address asset, uint256 amount) external payable;
}
