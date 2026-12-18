// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Economics} from "./lib/Economics.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {V3TwapOracle} from "./lib/V3TwapOracle.sol";
import {IMarketAdapter} from "./interfaces/IMarketAdapter.sol";
import {IUniswapV3PoolLike, IUniswapV3FactoryLike} from "./interfaces/IUniswapV3PoolLike.sol";

/// @notice SwapRouter02 exact-input entry points (public ABI of Uniswap SwapRouter02 `IV3SwapRouter`; no deadline field).
interface IV3SwapRouterBuyback {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IWETHLike {
    function deposit() external payable;
}

/// @title OmegaV3BuybackAdapter — the $LOCK market of the BuybackExecutor: Uniswap v3 through SwapRouter02.
/// @notice No owner, no roles, no setters, holds nothing between calls. Its routes are fixed at deployment, one per
///         input asset: direct (input -> $LOCK, one pool) or through one intermediate token (input -> mid -> $LOCK,
///         two pools). Native ETH input is wrapped to WETH first. Every pool is the canonical pool of the configured
///         Uniswap v3 factory.
///
///         The BuybackExecutor never trusts this contract: it measures the $LOCK that reaches the BurnVerifier and the
///         input that leaves itself, and enforces its own TWAP floor. `quoteExactIn` is the SPOT price of the route
///         net of pool fees, without price impact (an upper bound of the real output): the executor uses it only to
///         skip a batch when even an impact-free fill could not reach minOut. The swap itself enforces minOut.
contract OmegaV3BuybackAdapter is IMarketAdapter {
    using AssetTransfer for address;

    struct Route {
        address assetIn; // Economics.NATIVE for ETH (traded as WETH)
        address mid; // zero: direct
        uint24 midFee; // fee tier of the input/mid pool (routed only)
        uint24 lockFee; // fee tier of the (input or mid)/$LOCK pool
    }

    struct RouteInfo {
        address mid;
        uint24 midFee;
        uint24 lockFee;
        bool set;
    }

    IV3SwapRouterBuyback public immutable ROUTER;
    address public immutable FACTORY;
    address public immutable WETH;
    address public immutable LOCK;

    mapping(address assetIn => RouteInfo) internal _routes;
    address[] internal _assets;

    error ZeroAddress();
    error NoRoute(address assetIn);
    error WrongOutput(address assetOut);
    error DuplicateRoute(address assetIn);
    error NoPool(address tokenA, address tokenB, uint24 fee);
    error BadRoute(address assetIn);
    error Expired(uint256 deadline);
    error NativeValueMismatch(uint256 expected, uint256 got);
    error UnexpectedNativeValue();
    error ZeroAmount();
    error AmountTooLarge();

    event RouteSet(address indexed assetIn, address indexed mid, uint24 midFee, uint24 lockFee);

    constructor(address router, address factory, address weth, address lock, Route[] memory routes) {
        if (router == address(0) || factory == address(0) || weth == address(0) || lock == address(0)) revert ZeroAddress();
        if (weth == lock) revert BadRoute(weth);
        ROUTER = IV3SwapRouterBuyback(router);
        FACTORY = factory;
        WETH = weth;
        LOCK = lock;
        for (uint256 i = 0; i < routes.length; ++i) {
            Route memory r = routes[i];
            if (r.assetIn == address(0)) revert ZeroAddress();
            if (_routes[r.assetIn].set) revert DuplicateRoute(r.assetIn);
            address tokenIn = r.assetIn == Economics.NATIVE ? weth : r.assetIn;
            if (tokenIn == lock || r.mid == lock || r.mid == tokenIn) revert BadRoute(r.assetIn);
            if (r.mid == address(0)) {
                _pool(factory, tokenIn, lock, r.lockFee);
            } else {
                _pool(factory, tokenIn, r.mid, r.midFee);
                _pool(factory, r.mid, lock, r.lockFee);
            }
            _routes[r.assetIn] = RouteInfo(r.mid, r.midFee, r.lockFee, true);
            _assets.push(r.assetIn);
            emit RouteSet(r.assetIn, r.mid, r.midFee, r.lockFee);
        }
    }

    receive() external payable {
        revert UnexpectedNativeValue();
    }

    // ---------------------------------------------------------------- views

    function route(address assetIn) external view returns (RouteInfo memory) {
        return _routes[assetIn];
    }

    function routeAssets() external view returns (address[] memory) {
        return _assets;
    }

    /// @notice The canonical pools of `assetIn`'s route: (pool with $LOCK, hop pool or zero). Reverts without a route.
    function routePools(address assetIn) public view returns (address lockPool, address hopPool) {
        RouteInfo memory r = _route(assetIn);
        address tokenIn = _tokenIn(assetIn);
        if (r.mid == address(0)) return (_pool(FACTORY, tokenIn, LOCK, r.lockFee), address(0));
        return (_pool(FACTORY, r.mid, LOCK, r.lockFee), _pool(FACTORY, tokenIn, r.mid, r.midFee));
    }

    /// @inheritdoc IMarketAdapter
    /// @dev Spot price net of fees, no price impact: an upper bound of the real output.
    function quoteExactIn(address assetIn, address assetOut, uint256 amountIn) external view returns (uint256 amountOut) {
        if (assetOut != LOCK) revert WrongOutput(assetOut);
        RouteInfo memory r = _route(assetIn);
        address tokenIn = _tokenIn(assetIn);
        if (r.mid == address(0)) return _spotOut(tokenIn, LOCK, r.lockFee, amountIn);
        return _spotOut(r.mid, LOCK, r.lockFee, _spotOut(tokenIn, r.mid, r.midFee, amountIn));
    }

    // ---------------------------------------------------------------- swap

    /// @inheritdoc IMarketAdapter
    function swapExactIn(
        address assetIn,
        address assetOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        uint256 deadline
    ) external payable returns (uint256 amountOut) {
        if (assetOut != LOCK) revert WrongOutput(assetOut);
        if (block.timestamp > deadline) revert Expired(deadline);
        if (amountIn == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroAddress();
        RouteInfo memory r = _route(assetIn);
        address tokenIn;
        if (assetIn == Economics.NATIVE) {
            if (msg.value != amountIn) revert NativeValueMismatch(amountIn, msg.value);
            IWETHLike(WETH).deposit{value: amountIn}();
            tokenIn = WETH;
        } else {
            if (msg.value != 0) revert UnexpectedNativeValue();
            tokenIn = assetIn;
            tokenIn.safeTransferFrom(msg.sender, address(this), amountIn);
        }
        tokenIn.safeApprove(address(ROUTER), amountIn);
        if (r.mid == address(0)) {
            amountOut = ROUTER.exactInputSingle(
                IV3SwapRouterBuyback.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: LOCK,
                    fee: r.lockFee,
                    recipient: recipient,
                    amountIn: amountIn,
                    amountOutMinimum: minOut,
                    sqrtPriceLimitX96: 0
                })
            );
        } else {
            amountOut = ROUTER.exactInput(
                IV3SwapRouterBuyback.ExactInputParams({
                    path: abi.encodePacked(tokenIn, r.midFee, r.mid, r.lockFee, LOCK),
                    recipient: recipient,
                    amountIn: amountIn,
                    amountOutMinimum: minOut
                })
            );
        }
        tokenIn.safeApprove(address(ROUTER), 0);
    }

    // ---------------------------------------------------------------- internal

    function _route(address assetIn) private view returns (RouteInfo memory r) {
        r = _routes[assetIn];
        if (!r.set) revert NoRoute(assetIn);
    }

    function _tokenIn(address assetIn) private view returns (address) {
        return assetIn == Economics.NATIVE ? WETH : assetIn;
    }

    function _pool(address factory, address a, address b, uint24 fee) private view returns (address p) {
        p = IUniswapV3FactoryLike(factory).getPool(a, b, fee);
        if (p == address(0) || p.code.length == 0) revert NoPool(a, b, fee);
    }

    /// @dev `amountIn` of `tokenIn` at the pool's current sqrt price, minus the pool fee.
    function _spotOut(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn) private view returns (uint256) {
        if (amountIn > type(uint128).max) revert AmountTooLarge();
        IUniswapV3PoolLike p = IUniswapV3PoolLike(_pool(FACTORY, tokenIn, tokenOut, fee));
        (uint160 sqrtPriceX96,,,,,,) = p.slot0();
        uint256 afterFee = amountIn * (1_000_000 - uint256(fee)) / 1_000_000;
        return V3TwapOracle.quoteAtSqrtPrice(sqrtPriceX96, uint128(afterFee), tokenIn, tokenOut);
    }
}
