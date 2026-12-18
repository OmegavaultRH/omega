// SPDX-License-Identifier: MIT
// E2E test helper ONLY (apps/web/e2e/exec-swap-twap.mjs). Compiled and deployed on a LOCAL anvil fork, never on a real
// network. A synthetic "whale" uses it to push the price of a Uniswap v4 pool down (sell currency0 for currency1 up to a
// price limit), the way someone setting up a sandwich would, so the app's average-price warning can be tested.
pragma solidity 0.8.28;

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IPoolManagerLite {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IERC20Lite {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

contract E2EV4Push {
    IPoolManagerLite public immutable pm;

    constructor(IPoolManagerLite manager) {
        pm = manager;
    }

    /// Sell at most `maxIn` of currency0 into `key` until the price reaches `limit`. Native ETH comes from msg.value,
    /// an ERC-20 currency0 from the caller (approval needed). currency1 goes to the caller.
    function push(PoolKey calldata key, uint160 limit, uint256 maxIn) external payable {
        pm.unlock(abi.encode(key, limit, maxIn, msg.sender));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "only pool manager");
        (PoolKey memory key, uint160 limit, uint256 maxIn, address payer) = abi.decode(data, (PoolKey, uint160, uint256, address));
        int256 delta = pm.swap(key, SwapParams({zeroForOne: true, amountSpecified: -int256(maxIn), sqrtPriceLimitX96: limit}), "");
        int128 a0 = int128(delta >> 128);
        int128 a1 = int128(delta);
        uint256 owed = uint256(int256(-a0));
        if (key.currency0 == address(0)) {
            pm.settle{value: owed}();
        } else {
            pm.sync(key.currency0);
            require(IERC20Lite(key.currency0).transferFrom(payer, address(pm), owed), "pay");
            pm.settle();
        }
        if (a1 > 0) pm.take(key.currency1, payer, uint256(int256(a1)));
        return "";
    }

    receive() external payable {}
}
