// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Venue interfaces used by OmegaUniversalSwapAdapter.
/// @notice Omega-authored from the public ABIs (no Uniswap source copied). Selectors checked with `cast sig`:
///         SwapRouter02 exactInput((bytes,address,uint256,uint256)) = 0xb858183f;
///         v4 PoolManager swap((address,address,uint24,int24,address),(bool,int256,uint160),bytes) = 0xf3cd914c,
///         unlock(bytes) = 0x48c89491, sync(address) = 0xa5841194, settle() = 0x11da60b4, take(address,address,uint256)
///         = 0x0b0d9c09.

/// @notice SwapRouter02 (IV3SwapRouter) multi-hop exact input. No deadline argument; the adapter enforces it.
///         Path encoding: tokenIn (20 bytes) | fee (3 bytes) | token (20 bytes) | fee | ... | tokenOut.
interface IV3SwapRouterPath {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice The v4 PoolManager surface needed for an exact-input swap with flash accounting.
///         `Currency` and `IHooks` are user-defined value types over `address` in v4-core: ABI-identical.
///         `BalanceDelta` is an int256 packing amount0 (upper 128 bits) and amount1 (lower 128 bits), both from the
///         caller's point of view (negative = the caller owes the pool).
interface IV4PoolManagerSwap {
    struct PoolKey {
        address currency0; // sorted: currency0 < currency1; address(0) = native ETH
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified; // negative = exact input
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey calldata key, SwapParams calldata params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface IV4UnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

/// @notice EXTENSION POINT for venues that are not Uniswap pools (for example a launchpad bonding curve).
///         A venue is a separately reviewed wrapper contract that must be allowlisted through the adapter's
///         timelocked venue process before any quote can use it. Contract the adapter relies on:
///         - it pulls exactly `amountIn` of `tokenIn` from msg.sender with `transferFrom` (exact allowance given);
///         - it sends the output to msg.sender (the adapter), never elsewhere;
///         - `data` is venue-specific routing data that the user signed as part of the quote.
///         The adapter never trusts the returned amount: it measures its own balances before and after.
interface IOmegaSwapVenue {
    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata data)
        external
        returns (uint256 amountOut);
}

interface IWETH9Minimal {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @notice Uniswap v2 factory / pair surface used by the adapter's KIND_V2 legs (standard UniswapV2 ABI).
interface IUniswapV2FactoryMin {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}

interface IUniswapV2PairMin {
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}
