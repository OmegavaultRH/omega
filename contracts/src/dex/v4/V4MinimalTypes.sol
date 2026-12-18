// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title V4MinimalTypes — Omega-authored, ABI-compatible subset of the Uniswap v4 hook interface.
/// @notice NOT copied from v4-core (which is not installed in contracts/lib). Written from the public v4 ABI
///         so that a hook compiled here has the same selectors as `IHooks` (checked with `cast sig`:
///         beforeInitialize 0xdc98354e, beforeAddLiquidity 0x259982e5, beforeRemoveLiquidity 0x21d0ee70).
///         `Currency` and `IHooks` are user-defined types over `address` in v4; they are plain `address`
///         here, which is ABI-identical. Before any testnet use the hook must be compiled against the real
///         v4-core interfaces and tested against the deployed PoolManager (ADR-003 §7 gate G-4).
library V4MinimalTypes {
    struct PoolKey {
        address currency0; // sorted: currency0 < currency1; address(0) = native (not supported by Omega PoC)
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct ModifyLiquidityParams {
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        bytes32 salt;
    }

    // Hook permission flags live in the lowest 14 bits of the hook address (v4 `Hooks` library layout,
    // recalled from public v4 docs; re-verify against v4-core before use).
    uint160 internal constant BEFORE_INITIALIZE_FLAG = 1 << 13;
    uint160 internal constant AFTER_INITIALIZE_FLAG = 1 << 12;
    uint160 internal constant BEFORE_ADD_LIQUIDITY_FLAG = 1 << 11;
    uint160 internal constant AFTER_ADD_LIQUIDITY_FLAG = 1 << 10;
    uint160 internal constant BEFORE_REMOVE_LIQUIDITY_FLAG = 1 << 9;
    uint160 internal constant AFTER_REMOVE_LIQUIDITY_FLAG = 1 << 8;
    uint160 internal constant BEFORE_SWAP_FLAG = 1 << 7;
    uint160 internal constant AFTER_SWAP_FLAG = 1 << 6;
    uint160 internal constant BEFORE_DONATE_FLAG = 1 << 5;
    uint160 internal constant AFTER_DONATE_FLAG = 1 << 4;
    uint160 internal constant BEFORE_SWAP_RETURNS_DELTA_FLAG = 1 << 3;
    uint160 internal constant AFTER_SWAP_RETURNS_DELTA_FLAG = 1 << 2;
    uint160 internal constant AFTER_ADD_LIQUIDITY_RETURNS_DELTA_FLAG = 1 << 1;
    uint160 internal constant AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG = 1 << 0;
    uint160 internal constant ALL_HOOK_MASK = (1 << 14) - 1;

    /// @notice v4 `LPFeeLibrary.DYNAMIC_FEE_FLAG`: a PoolKey fee with this bit set means the LP fee is set by
    ///         the hook (initial LP fee 0). Recalled from public v4 docs; re-verify against v4-core before use.
    uint24 internal constant DYNAMIC_FEE_FLAG = 0x800000;

    function toId(PoolKey memory key) internal pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }
}

/// @notice Minimal PoolManager surface used by the Omega protected-liquidity router (v4 names and
///         semantics; return types simplified: v4 returns packed `BalanceDelta`s, the PoC returns two int256).
interface IPoolManagerMinimal {
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(
        V4MinimalTypes.PoolKey calldata key,
        V4MinimalTypes.ModifyLiquidityParams calldata params,
        bytes calldata hookData
    ) external returns (int256 delta0, int256 delta1);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface IUnlockCallbackMinimal {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

/// @notice v4 StateView `getSlot0(PoolId)`; PoolId is bytes32.
interface IStateViewMinimal {
    function getSlot0(bytes32 poolId)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
}

/// @notice Anything that can say whether an address is an Omega PQ vault (OmegaVaultFactory.isVault).
interface IVaultRegistryMinimal {
    function isVault(address account) external view returns (bool);
}
