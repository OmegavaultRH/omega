// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IMarketAdapter — pluggable, allowlisted $LOCK market.
/// @notice The executor never trusts the return values: it measures the $LOCK balance delta of the
///         BurnVerifier and the input-asset balance delta of itself.
interface IMarketAdapter {
    /// @notice Current onchain quote for an exact-in swap. Used only as a liquidity sanity check.
    function quoteExactIn(address assetIn, address assetOut, uint256 amountIn) external view returns (uint256 amountOut);

    /// @notice Pull exactly `amountIn` of `assetIn` from msg.sender (or take msg.value for native),
    ///         deliver at least `minOut` of `assetOut` to `recipient`, or revert.
    function swapExactIn(
        address assetIn,
        address assetOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        uint256 deadline
    ) external payable returns (uint256 amountOut);
}
