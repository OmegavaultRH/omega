// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {V4MinimalTypes, IUnlockCallbackMinimal} from "../../../src/dex/v4/V4MinimalTypes.sol";
import {IERC20Like} from "../../../src/economics/interfaces/IERC20Like.sol";

/// @title MockPoolManager — TEST ONLY. Omega-written stand-in for the v4 PoolManager. It models ONLY:
///        - hook permission bits in the hook address, and calling beforeInitialize / beforeAdd / beforeRemove
///          with the v4 argument order, requiring the selector as return value;
///        - per-position liquidity keyed by (owner = msg.sender, tickLower, tickUpper, salt);
///        - flash accounting: unlock → callback; sync / settle / take; every currency delta must net to zero
///          before unlock returns (CurrencyNotSettled).
///        It does NOT model ticks, prices, swap math, LP fee growth, protocol fees or donate. Liquidity maps
///        1:1 to token amounts in both currencies. Not a substitute for testing against v4-core.
contract MockPoolManager {
    struct PoolState {
        bool initialized;
        uint160 sqrtPriceX96;
    }

    mapping(bytes32 => PoolState) public pools;
    mapping(bytes32 => uint256) public positionLiquidity;
    mapping(address => int256) public currencyDelta; // of the current locker
    uint256 public nonzeroDeltaCount;
    address public locker;
    address internal _synced;
    uint256 internal _syncedBalance;

    error AlreadyUnlocked();
    error ManagerLocked();
    error CurrencyNotSettled();
    error PoolNotInitialized();
    error AlreadyInitialized();
    error HookCallFailed(bytes reason);
    error InvalidHookResponse();
    error InsufficientLiquidity();
    error NothingSynced();

    function initialize(V4MinimalTypes.PoolKey calldata key, uint160 sqrtPriceX96) external {
        bytes32 id = V4MinimalTypes.toId(key);
        if (pools[id].initialized) revert AlreadyInitialized();
        if (_has(key.hooks, V4MinimalTypes.BEFORE_INITIALIZE_FLAG)) {
            _callHook(
                key.hooks,
                abi.encodeWithSignature(
                    "beforeInitialize(address,(address,address,uint24,int24,address),uint160)", msg.sender, key, sqrtPriceX96
                ),
                bytes4(keccak256("beforeInitialize(address,(address,address,uint24,int24,address),uint160)"))
            );
        }
        pools[id] = PoolState(true, sqrtPriceX96);
    }

    function unlock(bytes calldata data) external returns (bytes memory result) {
        if (locker != address(0)) revert AlreadyUnlocked();
        locker = msg.sender;
        result = IUnlockCallbackMinimal(msg.sender).unlockCallback(data);
        if (nonzeroDeltaCount != 0) revert CurrencyNotSettled();
        locker = address(0);
    }

    function modifyLiquidity(
        V4MinimalTypes.PoolKey calldata key,
        V4MinimalTypes.ModifyLiquidityParams calldata params,
        bytes calldata hookData
    ) external returns (int256 delta0, int256 delta1) {
        if (msg.sender != locker) revert ManagerLocked();
        bytes32 id = V4MinimalTypes.toId(key);
        if (!pools[id].initialized) revert PoolNotInitialized();
        bool adding = params.liquidityDelta > 0;
        string memory sig = adding
            ? "beforeAddLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"
            : "beforeRemoveLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)";
        uint160 flag = adding ? V4MinimalTypes.BEFORE_ADD_LIQUIDITY_FLAG : V4MinimalTypes.BEFORE_REMOVE_LIQUIDITY_FLAG;
        if (_has(key.hooks, flag)) {
            _callHook(key.hooks, abi.encodeWithSignature(sig, msg.sender, key, params, hookData), bytes4(keccak256(bytes(sig))));
        }

        bytes32 pos = keccak256(abi.encode(id, msg.sender, params.tickLower, params.tickUpper, params.salt));
        if (adding) {
            positionLiquidity[pos] += uint256(params.liquidityDelta);
        } else {
            uint256 dec = uint256(-params.liquidityDelta);
            if (positionLiquidity[pos] < dec) revert InsufficientLiquidity();
            positionLiquidity[pos] -= dec;
        }
        delta0 = -params.liquidityDelta;
        delta1 = -params.liquidityDelta;
        _account(key.currency0, delta0);
        _account(key.currency1, delta1);
    }

    function sync(address currency) external {
        _synced = currency;
        _syncedBalance = IERC20Like(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        if (msg.sender != locker) revert ManagerLocked();
        if (_synced == address(0)) revert NothingSynced();
        paid = IERC20Like(_synced).balanceOf(address(this)) - _syncedBalance;
        _account(_synced, int256(paid));
        _synced = address(0);
    }

    function take(address currency, address to, uint256 amount) external {
        if (msg.sender != locker) revert ManagerLocked();
        _account(currency, -int256(amount));
        require(IERC20Like(currency).transfer(to, amount), "take");
    }

    function positionKey(bytes32 poolId, address owner, int24 tl, int24 tu, bytes32 salt) external pure returns (bytes32) {
        return keccak256(abi.encode(poolId, owner, tl, tu, salt));
    }

    function _account(address currency, int256 d) internal {
        if (d == 0) return;
        int256 prev = currencyDelta[currency];
        int256 next = prev + d;
        if (prev == 0) nonzeroDeltaCount++;
        else if (next == 0) nonzeroDeltaCount--;
        currencyDelta[currency] = next;
    }

    function _has(address hooks, uint160 flag) internal pure returns (bool) {
        return uint160(hooks) & flag != 0;
    }

    function _callHook(address hooks, bytes memory data, bytes4 expected) internal {
        (bool ok, bytes memory ret) = hooks.call(data);
        if (!ok) revert HookCallFailed(ret);
        if (ret.length < 32 || bytes4(abi.decode(ret, (bytes32))) != expected) revert InvalidHookResponse();
    }
}
