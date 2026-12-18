// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {V4MinimalTypes, IVaultRegistryMinimal} from "./V4MinimalTypes.sol";

/// @title OmegaProtectedLPHook — EXPERIMENTAL / LOCAL ONLY design PoC of a Uniswap v4 hook.
/// @notice Tested ONLY against Omega's own minimal mock PoolManager (test/dex/mocks/MockPoolManager.sol), because
///         v4-core is not installed. It has never touched the real PoolManager. See docs/protected-liquidity.md.
///
///         Policy for every pool initialized with this hook ("protected pool"):
///         - liquidity can be added or removed ONLY through the immutable OmegaProtectedLiquidityRouter
///           (`sender == ROUTER`);
///         - the position salt must encode an address registered as an Omega PQ vault
///           (`VAULTS.isVault(address(uint160(uint256(salt))))`, upper 96 bits zero). The router sets
///           salt = msg.sender, so only that vault can ever touch its position, and the vault itself needs an
///           ML-DSA device signature (OmegaVault.execute) for every call.
///
///         What this does NOT do: protect against impermanent loss, price manipulation, PoolManager or
///         hook bugs, or a compromised vault device key. It takes no fee: Omega service fees stay in the
///         adapter layer and LP fees accrue to positions as usual. Swaps are not restricted.
contract OmegaProtectedLPHook {
    address public immutable POOL_MANAGER;
    address public immutable ROUTER;
    IVaultRegistryMinimal public immutable VAULTS;

    /// @notice beforeInitialize | beforeAddLiquidity | beforeRemoveLiquidity, nothing else.
    uint160 public constant REQUIRED_FLAGS = V4MinimalTypes.BEFORE_INITIALIZE_FLAG
        | V4MinimalTypes.BEFORE_ADD_LIQUIDITY_FLAG | V4MinimalTypes.BEFORE_REMOVE_LIQUIDITY_FLAG;

    error HookAddressFlagsMismatch(uint160 flags);
    error NotPoolManager();
    error NotProtectedRouter(address sender);
    error OwnerNotVault(address owner);
    error MalformedSalt(bytes32 salt);
    error WrongHook();
    error NativeCurrencyUnsupported();
    error DynamicFeeUnsupported(uint24 fee);

    constructor(address poolManager, address router, IVaultRegistryMinimal vaults) {
        if (poolManager == address(0) || router == address(0) || address(vaults) == address(0)) revert WrongHook();
        uint160 flags = uint160(address(this)) & V4MinimalTypes.ALL_HOOK_MASK;
        if (flags != REQUIRED_FLAGS) revert HookAddressFlagsMismatch(flags);
        POOL_MANAGER = poolManager;
        ROUTER = router;
        VAULTS = vaults;
    }

    modifier onlyPoolManager() {
        if (msg.sender != POOL_MANAGER) revert NotPoolManager();
        _;
    }

    function beforeInitialize(address, V4MinimalTypes.PoolKey calldata key, uint160)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        if (key.hooks != address(this)) revert WrongHook();
        if (key.currency0 == address(0)) revert NativeCurrencyUnsupported();
        // Red-team RT-DEX-07: a dynamic-fee key starts at LP fee 0 and only the hook could ever raise it. This
        // hook has no fee logic, so such a pool would pay protected LPs nothing forever. Refuse it.
        if (key.fee & V4MinimalTypes.DYNAMIC_FEE_FLAG != 0) revert DynamicFeeUnsupported(key.fee);
        return this.beforeInitialize.selector;
    }

    function beforeAddLiquidity(
        address sender,
        V4MinimalTypes.PoolKey calldata,
        V4MinimalTypes.ModifyLiquidityParams calldata params,
        bytes calldata
    ) external view onlyPoolManager returns (bytes4) {
        _check(sender, params.salt);
        return this.beforeAddLiquidity.selector;
    }

    function beforeRemoveLiquidity(
        address sender,
        V4MinimalTypes.PoolKey calldata,
        V4MinimalTypes.ModifyLiquidityParams calldata params,
        bytes calldata
    ) external view onlyPoolManager returns (bytes4) {
        _check(sender, params.salt);
        return this.beforeRemoveLiquidity.selector;
    }

    function _check(address sender, bytes32 salt) private view {
        if (sender != ROUTER) revert NotProtectedRouter(sender);
        if (uint256(salt) >> 160 != 0) revert MalformedSalt(salt);
        address owner = address(uint160(uint256(salt)));
        if (!VAULTS.isVault(owner)) revert OwnerNotVault(owner);
    }
}
