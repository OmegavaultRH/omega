// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {BuybackExecutor} from "../../../src/economics/BuybackExecutor.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {BuybackReserve} from "../../../src/economics/BuybackReserve.sol";
import {BurnVerifier} from "../../../src/economics/BurnVerifier.sol";
import {TickMath} from "../../../src/economics/lib/TickMath.sol";
import {V3TwapOracle} from "../../../src/economics/lib/V3TwapOracle.sol";
import {IUniswapV3PoolLike, IUniswapV3FactoryLike} from "../../../src/economics/interfaces/IUniswapV3PoolLike.sol";
import {noInitialConfig} from "../../../src/economics/lib/BuybackInit.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

contract ForkTwapHarness {
    function meanTick(address pool, uint32 window) external view returns (int24) {
        return V3TwapOracle.meanTick(IUniswapV3PoolLike(pool), window);
    }

    function oldest(address pool) external view returns (uint32) {
        return V3TwapOracle.oldestObservationSecondsAgo(IUniswapV3PoolLike(pool));
    }

    function quoteAtTick(int24 t, uint128 amt, address base, address quote) external pure returns (uint256) {
        return V3TwapOracle.quoteAtTick(t, amt, base, quote);
    }

    function sqrtAt(int24 t) external pure returns (uint160) {
        return TickMath.getSqrtRatioAtTick(t);
    }
}

/// READ-ONLY fork test against Robinhood Chain mainnet (4663). Proves the vendored TickMath / TWAP code agrees
/// with a real Uniswap v3 WETH/USDG pool. Nothing is signed or broadcast: the fork lives in Foundry's memory.
///
///   OMEGA_LIVE=1 forge test --match-path test/economics/redteam/RT_BuybackTwapFork.t.sol -vv
///
/// Skipped unless OMEGA_LIVE=1; skipped (not failed) when the RPC is unreachable.
/// Addresses: docs/chain-support-matrix.md (Uniswap v3 Factory, QuoterV2, WETH, USDG on 4663).
contract RT_BuybackTwapForkTest is Test {
    address internal constant V3_FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    uint24 internal constant FEE = 500;

    ForkTwapHarness internal h;
    IUniswapV3PoolLike internal pool;

    function setUp() public {
        if (!vm.envOr("OMEGA_LIVE", false)) {
            vm.skip(true);
            return;
        }
        (bool latest, uint256 pinned) = ForkBlocks.blockFor("rh_mainnet", 4663);
        try this.forkRobinhood(latest, pinned) {}
        catch {
            console2.log("RPC unreachable: skipping live fork test");
            vm.skip(true);
            return;
        }
        assertEq(block.chainid, 4663);
        h = new ForkTwapHarness();
        pool = IUniswapV3PoolLike(IUniswapV3FactoryLike(V3_FACTORY).getPool(WETH, USDG, FEE));
        assertTrue(address(pool).code.length > 0, "no WETH/USDG 0.05% pool");
    }

    /// External so setUp can catch an unreachable RPC.
    function forkRobinhood(bool latest, uint256 pinned) external {
        if (latest) vm.createSelectFork("rh_mainnet");
        else vm.createSelectFork("rh_mainnet", pinned);
    }

    function test_live_poolIdentity() public view {
        (address t0, address t1) = WETH < USDG ? (WETH, USDG) : (USDG, WETH);
        assertEq(pool.token0(), t0);
        assertEq(pool.token1(), t1);
        assertEq(pool.fee(), FEE);
    }

    /// slot0.sqrtPriceX96 must lie in [sqrt(tick), sqrt(tick + 1)) computed by our TickMath.
    function test_live_tickMathBracketsSpot() public view {
        (uint160 sqrtP, int24 tick,,,,,) = pool.slot0();
        assertLe(h.sqrtAt(tick), sqrtP);
        assertLt(sqrtP, h.sqrtAt(tick + 1));
    }

    /// Mean tick from our library == an independent recomputation from pool.observe; the observation history
    /// check agrees with what the pool can actually serve.
    function test_live_meanTickMatchesObserve() public view {
        uint32 avail = h.oldest(address(pool));
        uint32 window = avail >= 30 minutes ? 30 minutes : avail;
        console2.log("oldest observation (s ago)", avail);
        console2.log("window (s)", window);
        int24 mine = h.meanTick(address(pool), window);
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        (int56[] memory c,) = pool.observe(ago);
        int56 d = c[1] - c[0];
        int56 expected = d / int56(uint56(window));
        if (d < 0 && d % int56(uint56(window)) != 0) expected--;
        assertEq(int56(mine), expected);
        (, int24 spot,,,,,) = pool.slot0();
        console2.log("mean tick", int256(mine));
        console2.log("spot tick", int256(spot));
        // Older than the stored history must revert, not extrapolate.
        if (avail < type(uint32).max) {
            try h.meanTick(address(pool), avail + 1) {
                revert("expected ObservationHistoryTooShort");
            } catch (bytes memory err) {
                assertEq(
                    keccak256(err),
                    keccak256(abi.encodeWithSelector(V3TwapOracle.ObservationHistoryTooShort.selector, avail, avail + 1))
                );
            }
        }
    }

    /// Spot quote from our math, less the pool fee, matches QuoterV2 for a small trade within 0.1%.
    function test_live_quoteMatchesQuoterV2() public {
        (, int24 tick,,,,,) = pool.slot0();
        uint128 amountIn = 1e15; // 0.001 WETH: negligible price impact
        uint256 mine = h.quoteAtTick(tick, amountIn, WETH, USDG);
        (uint256 quoter,,,) = IQuoterV2(QUOTER_V2).quoteExactInputSingle(
            IQuoterV2.QuoteExactInputSingleParams({tokenIn: WETH, tokenOut: USDG, amountIn: amountIn, fee: FEE, sqrtPriceLimitX96: 0})
        );
        uint256 mineAfterFee = mine * (1e6 - FEE) / 1e6;
        console2.log("quoteAtTick(spot) USDG per 0.001 WETH", mine);
        console2.log("QuoterV2 USDG per 0.001 WETH", quoter);
        assertApproxEqRel(quoter, mineAfterFee, 1e15); // 0.1%: one tick (0.01%) + rounding + impact
    }

    /// End to end through BuybackExecutor on the fork (local, nothing broadcast): WETH stands in for $LOCK and
    /// USDG for the input asset. The real factory is configured, so the canonical check runs against it.
    function test_live_executorAcceptsCanonicalPool_andFloorMatches() public {
        address admin = makeAddr("admin");
        address g = makeAddr("guardian");
        address adapter = makeAddr("adapter");
        AssetRegistry registry = new AssetRegistry(admin);
        BuybackReserve reserve = new BuybackReserve(admin);
        BurnVerifier bv = new BurnVerifier(admin, WETH, BurnVerifier.BurnMethod.IrrecoverableTransfer);
        BuybackExecutor e = new BuybackExecutor(admin, registry, reserve, bv, WETH, 100, V3_FACTORY, address(0), 2 days, noInitialConfig());
        vm.startPrank(admin);
        e.grantRole(e.MARKET_MANAGER_ROLE(), admin);
        e.grantRole(e.BUYBACK_GUARDIAN_ROLE(), g);
        uint32 avail = h.oldest(address(pool));
        uint32 window = avail >= 30 minutes ? 30 minutes : (avail >= 10 minutes ? 10 minutes : 0);
        if (window == 0) {
            console2.log("pool history < 10 min: executor would refuse this pool (expected behaviour)");
            vm.stopPrank();
            return;
        }
        e.scheduleMarket(adapter, USDG, address(pool), window);
        vm.warp(block.timestamp + 2 days);
        vm.stopPrank();
        // After warping 2 days the fork has no new observations; the history still covers the window
        // (the last observation is extrapolated at the current tick, exactly as v3 does).
        vm.prank(admin);
        e.executeMarket(adapter, USDG, address(pool), window);
        (uint256 twapOut, uint256 floor) = e.twapFloor(adapter, USDG, 1_000e6);
        int24 mt = h.meanTick(address(pool), window);
        assertEq(twapOut, h.quoteAtTick(mt, 1_000e6, USDG, WETH));
        assertEq(floor, twapOut * 9_900 / 10_000);
        console2.log("TWAP WETH per 1000 USDG", twapOut);
    }
}
