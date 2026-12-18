// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "../../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../../economics/lib/AssetTransfer.sol";
import {V4MinimalTypes, IPoolManagerMinimal, IUnlockCallbackMinimal} from "./V4MinimalTypes.sol";

/// @title OmegaProtectedLiquidityRouter — EXPERIMENTAL / LOCAL ONLY companion of OmegaProtectedLPHook.
/// @notice The position owner in the PoolManager is this router; the salt is the calling vault's address,
///         always taken from msg.sender. Consequences:
///         - only the vault that created a position can modify it;
///         - withdrawn tokens go ONLY to that vault (no recipient argument exists);
///         - the router holds nothing between calls and has no admin, no upgrade, no sweep.
///         The vault funds additions with an exact ERC-20 approval to this router (OmegaVault APPROVE action),
///         and calls add/remove through OmegaVault EXECUTE, so both need an ML-DSA device signature.
///         Tested only against test/dex/mocks/MockPoolManager.sol.
contract OmegaProtectedLiquidityRouter is IUnlockCallbackMinimal, ReentrancyGuard {
    using AssetTransfer for address;

    IPoolManagerMinimal public immutable POOL_MANAGER;

    struct CallbackData {
        address vault;
        V4MinimalTypes.PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        uint256 limit0; // add: max paid; remove: min received
        uint256 limit1;
    }

    event ProtectedLiquidityModified(
        address indexed vault, bytes32 indexed poolId, int24 tickLower, int24 tickUpper, int256 liquidityDelta, int256 delta0, int256 delta1
    );

    error NotPoolManager();
    error Expired();
    error ZeroLiquidity();
    error NativeCurrencyUnsupported();
    error SlippageExceeded(uint256 amount, uint256 limit);
    error UnexpectedDelta();

    constructor(IPoolManagerMinimal poolManager) {
        POOL_MANAGER = poolManager;
    }

    function addLiquidity(
        V4MinimalTypes.PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 max0,
        uint256 max1,
        uint64 deadline
    ) external nonReentrant returns (int256 delta0, int256 delta1) {
        if (liquidity == 0) revert ZeroLiquidity();
        return _run(key, tickLower, tickUpper, int256(uint256(liquidity)), max0, max1, deadline);
    }

    function removeLiquidity(
        V4MinimalTypes.PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 min0,
        uint256 min1,
        uint64 deadline
    ) external nonReentrant returns (int256 delta0, int256 delta1) {
        if (liquidity == 0) revert ZeroLiquidity();
        return _run(key, tickLower, tickUpper, -int256(uint256(liquidity)), min0, min1, deadline);
    }

    function _run(
        V4MinimalTypes.PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        int256 liquidityDelta,
        uint256 limit0,
        uint256 limit1,
        uint64 deadline
    ) private returns (int256 delta0, int256 delta1) {
        if (block.timestamp > deadline) revert Expired();
        if (key.currency0 == address(0)) revert NativeCurrencyUnsupported();
        CallbackData memory cb = CallbackData(msg.sender, key, tickLower, tickUpper, liquidityDelta, limit0, limit1);
        bytes memory ret = POOL_MANAGER.unlock(abi.encode(cb));
        (delta0, delta1) = abi.decode(ret, (int256, int256));
        emit ProtectedLiquidityModified(
            msg.sender, V4MinimalTypes.toId(key), tickLower, tickUpper, liquidityDelta, delta0, delta1
        );
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        CallbackData memory cb = abi.decode(data, (CallbackData));
        (int256 d0, int256 d1) = POOL_MANAGER.modifyLiquidity(
            cb.key,
            V4MinimalTypes.ModifyLiquidityParams({
                tickLower: cb.tickLower,
                tickUpper: cb.tickUpper,
                liquidityDelta: cb.liquidityDelta,
                salt: bytes32(uint256(uint160(cb.vault)))
            }),
            ""
        );
        bool adding = cb.liquidityDelta > 0;
        _resolve(cb.key.currency0, d0, cb.vault, cb.limit0, adding);
        _resolve(cb.key.currency1, d1, cb.vault, cb.limit1, adding);
        return abi.encode(d0, d1);
    }

    /// @dev Negative delta: caller owes the pool (pay from the vault). Positive: the pool owes the caller
    ///      (take straight to the vault). Adds must not produce positive deltas beyond accrued fees, and the
    ///      PoC refuses any sign that does not match the direction (fees are not modelled by the mock).
    function _resolve(address currency, int256 delta, address vault, uint256 limit, bool adding) private {
        if (delta < 0) {
            if (!adding) revert UnexpectedDelta();
            uint256 owed = uint256(-delta);
            if (owed > limit) revert SlippageExceeded(owed, limit);
            POOL_MANAGER.sync(currency);
            currency.safeTransferFrom(vault, address(POOL_MANAGER), owed);
            POOL_MANAGER.settle();
        } else if (delta > 0) {
            if (adding) revert UnexpectedDelta();
            uint256 due = uint256(delta);
            if (due < limit) revert SlippageExceeded(due, limit);
            POOL_MANAGER.take(currency, vault, due);
        } else if (!adding && limit != 0) {
            revert SlippageExceeded(0, limit);
        }
    }
}
