// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IV3SwapRouterMinimal — the ONE SwapRouter02 entry point the Omega fee adapter may call.
/// @notice Written for Omega from the public ABI of Uniswap SwapRouter02 (`IV3SwapRouter.exactInputSingle`,
///         selector 0x04e45aaf, checked with `cast sig`). No Uniswap source was copied.
/// @dev SwapRouter02 semantics the adapter relies on (and that the test mock reproduces):
///      - pulls exactly `amountIn` of `tokenIn` from msg.sender via `transferFrom` (unless sqrtPriceLimitX96
///        stops the swap early: the adapter always passes 0, so partial fills cannot happen);
///      - sends output to `recipient`; recipient `address(1)` means msg.sender and `address(2)` means the
///        router itself (SwapRouter02 `Constants.MSG_SENDER` / `ADDRESS_THIS`), so the adapter rejects both;
///      - reverts "Too little received" when output < amountOutMinimum;
///      - has no deadline argument (deadline only via `multicall(uint256,bytes[])`), so the adapter enforces it.
interface IV3SwapRouterMinimal {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}
