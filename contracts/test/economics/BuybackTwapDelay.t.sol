// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {TickMath} from "../../src/economics/lib/TickMath.sol";
import {FullMath} from "../../src/economics/lib/FullMath.sol";
import {V3TwapOracle} from "../../src/economics/lib/V3TwapOracle.sol";
import {IUniswapV3PoolLike} from "../../src/economics/interfaces/IUniswapV3PoolLike.sol";
import {MockV3OraclePool} from "../../src/mocks/MockV3OraclePool.sol";
import {noInitialConfig} from "../../src/economics/lib/BuybackInit.sol";

/// Exposes the internal oracle/math libraries to tests.
contract TwapHarness {
    function sqrtAt(int24 t) external pure returns (uint160) {
        return TickMath.getSqrtRatioAtTick(t);
    }

    function mulDiv(uint256 a, uint256 b, uint256 d) external pure returns (uint256) {
        return FullMath.mulDiv(a, b, d);
    }

    function quoteAtTick(int24 t, uint128 amt, address base, address quote) external pure returns (uint256) {
        return V3TwapOracle.quoteAtTick(t, amt, base, quote);
    }

    function meanTick(address pool, uint32 window) external view returns (int24) {
        return V3TwapOracle.meanTick(IUniswapV3PoolLike(pool), window);
    }

    function oldest(address pool) external view returns (uint32) {
        return V3TwapOracle.oldestObservationSecondsAgo(IUniswapV3PoolLike(pool));
    }
}

/// Buyback price floor (TWAP of a reference v3 pool) and delayed configuration. Red-team RT-06/RT-07.
contract BuybackTwapDelayTest is EconomicsFixture {
    TwapHarness internal h;

    function setUp() public override {
        super.setUp();
        h = new TwapHarness();
        _collectAndSettle(address(usdc), 1_000_000); // reserve 400_000
    }

    // ---------------------------------------------------------------- math

    function test_tickMath_bounds() public view {
        assertEq(h.sqrtAt(TickMath.MIN_TICK), TickMath.MIN_SQRT_RATIO);
        assertEq(h.sqrtAt(TickMath.MAX_TICK), TickMath.MAX_SQRT_RATIO);
        assertEq(h.sqrtAt(0), 1 << 96);
        // Known value: tick 1 = sqrt(1.0001) * 2^96 = 79232123823359799118286999568 (rounded up).
        assertEq(h.sqrtAt(1), 79232123823359799118286999568);
        assertEq(h.sqrtAt(-1), 79224201403219477170569942574);
    }

    function test_tickMath_outOfRangeReverts() public {
        vm.expectRevert(abi.encodeWithSelector(TickMath.TickOutOfRange.selector, TickMath.MAX_TICK + 1));
        h.sqrtAt(TickMath.MAX_TICK + 1);
        vm.expectRevert(abi.encodeWithSelector(TickMath.TickOutOfRange.selector, TickMath.MIN_TICK - 1));
        h.sqrtAt(TickMath.MIN_TICK - 1);
    }

    function testFuzz_tickMath_monotonicAndReciprocal(int24 t) public view {
        t = int24(bound(t, TickMath.MIN_TICK, TickMath.MAX_TICK - 1));
        assertLt(h.sqrtAt(t), h.sqrtAt(t + 1));
        if (t > TickMath.MIN_TICK) {
            // sqrt(p(t)) * sqrt(p(-t)) == 2^192 up to rounding of both values.
            uint256 prod = FullMath.mulDiv(h.sqrtAt(t), h.sqrtAt(-t), 1 << 96);
            assertApproxEqRel(prod, 1 << 96, 1e9); // 1e-9 relative
        }
    }

    function testFuzz_mulDiv_matchesNaive(uint128 a, uint128 b, uint256 d) public view {
        d = bound(d, 1, type(uint256).max);
        assertEq(h.mulDiv(a, b, d), uint256(a) * b / d);
    }

    function test_mulDiv_512bit() public {
        assertEq(h.mulDiv(type(uint256).max, type(uint256).max, type(uint256).max), type(uint256).max);
        assertEq(h.mulDiv(1 << 255, 4, 8), 1 << 254);
        assertEq(h.mulDiv(1 << 200, 1 << 100, 1 << 150), 1 << 150);
        vm.expectRevert(FullMath.MulDivOverflow.selector);
        h.mulDiv(type(uint256).max, 2, 1);
        vm.expectRevert(FullMath.MulDivOverflow.selector);
        h.mulDiv(1, 1, 0);
    }

    function test_quoteAtTick_directionAndValue() public view {
        address a = address(0x1000);
        address b = address(0x2000);
        assertEq(h.quoteAtTick(0, 1e18, a, b), 1e18);
        // 1.0001^6931 * 1e18 = 1999836340196927629.32 (60-digit decimal): exact to the wei after flooring.
        uint256 out = h.quoteAtTick(6931, 1e18, a, b);
        assertEq(out, 1999836340196927629);
        uint256 back = h.quoteAtTick(6931, uint128(out), b, a);
        assertApproxEqRel(back, 1e18, 1e9);
        // Large ticks take the 128-bit branch.
        assertGt(h.quoteAtTick(800_000, 1, a, b), 1e34);
    }

    function test_meanTick_roundsTowardNegativeInfinity() public {
        MockV3OraclePool p = new MockV3OraclePool(address(usdc), address(lock), 3000, 0, uint32(block.timestamp - 1 days), 100);
        p.setTick(-1);
        vm.warp(block.timestamp + 900);
        // [now-1800, now-900] at tick 0, [now-900, now] at tick -1: mean -0.5 -> -1.
        assertEq(h.meanTick(address(p), 1800), -1);
        assertEq(h.meanTick(address(p), 900), -1);
        p.setTick(3);
        vm.warp(block.timestamp + 900);
        // [-1 for 900 s, 3 for 900 s] = mean 1
        assertEq(h.meanTick(address(p), 1800), 1);
        assertEq(h.oldest(address(p)), 1 days + 1800);
        vm.expectRevert(V3TwapOracle.ZeroWindow.selector);
        h.meanTick(address(p), 0);
    }

    function test_oldestObservation_ringWrapped() public {
        MockV3OraclePool p = new MockV3OraclePool(address(usdc), address(lock), 3000, 0, uint32(block.timestamp - 1 days), 3);
        for (uint256 i = 1; i <= 5; ++i) {
            vm.warp(block.timestamp + 100);
            p.setTick(int24(int256(i)));
        }
        // 6 observations written into 3 slots: the oldest kept is the 4th (written 200 s ago).
        assertEq(h.oldest(address(p)), 200);
        vm.expectRevert(abi.encodeWithSelector(V3TwapOracle.ObservationHistoryTooShort.selector, 200, 201));
        h.meanTick(address(p), 201);
        assertEq(h.meanTick(address(p), 200), 3); // tick 3 for 100 s, tick 4 for 100 s: mean 3.5 -> 3
    }

    // ---------------------------------------------------------------- floor at execution

    function test_twapFloor_matchesPool_andEmitted() public {
        (uint256 twapOut, uint256 floor) = executor.twapFloor(address(market), address(usdc), 100_000);
        assertEq(twapOut, h.quoteAtTick(_marketTick(address(usdc)), 100_000, address(usdc), address(lock)) * (1e6 - usdcPool.fee()) / 1e6, "net of the pool fee");
        assertEq(floor, twapOut * (10_000 - MAX_SLIPPAGE) / 10_000);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectEmit(address(executor));
        emit BuybackExecutor.TwapReference(1, address(usdcPool), _marketTick(address(usdc)), twapOut, floor);
        vm.prank(keeper);
        (bool ok,) = executor.executeBuyback(q);
        assertTrue(ok);
    }

    function test_minOutBelowTwapFloor_reverts_evenIfKeeperQuoteAgrees() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        (, uint256 floor) = executor.twapFloor(address(market), address(usdc), 100_000);
        q.quotedOut = floor - 1;
        q.minOut = floor - 1;
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BelowTwapFloor.selector, floor - 1, floor));
        executor.executeBuyback(q);
        q.quotedOut = floor;
        q.minOut = floor;
        vm.prank(keeper);
        (bool ok,) = executor.executeBuyback(q);
        assertTrue(ok);
    }

    function test_amountAboveUint128_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.AmountTooLarge.selector, uint256(type(uint128).max) + 1));
        executor.twapFloor(address(market), address(usdc), uint256(type(uint128).max) + 1);
    }

    // ---------------------------------------------------------------- delayed configuration

    function test_schedule_requiresGuardian() public {
        BuybackExecutor e = new BuybackExecutor(
            admin, registry, reserve, burnVerifier, address(lock), 100, address(v3Factory), address(weth), 2 days, noInitialConfig()
        );
        vm.startPrank(admin);
        e.grantRole(e.MARKET_MANAGER_ROLE(), admin);
        vm.expectRevert(BuybackExecutor.NoGuardian.selector);
        e.scheduleMarket(address(market), address(usdc), address(usdcPool), 0);
        vm.expectRevert(BuybackExecutor.NoGuardian.selector);
        e.scheduleKeeperGrant(keeper);
        vm.stopPrank();
    }

    function test_delay_readyBoundary_grace_andReschedule() public {
        vm.startPrank(admin);
        bytes32 id = executor.scheduleBatchCapIncrease(address(lock), 5);
        uint256 readyAt = block.timestamp + BUYBACK_CONFIG_DELAY;
        assertEq(executor.opReadyAt(id), readyAt);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.AlreadyScheduled.selector, id));
        executor.scheduleBatchCapIncrease(address(lock), 5);
        vm.warp(readyAt - 1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotReady.selector, id, readyAt));
        executor.executeBatchCapIncrease(address(lock), 5);
        vm.warp(readyAt + executor.EXECUTION_GRACE() + 1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.OperationExpired.selector, id, readyAt + executor.EXECUTION_GRACE()));
        executor.executeBatchCapIncrease(address(lock), 5);
        // expired: may be scheduled again, and executed exactly at readyAt
        executor.scheduleBatchCapIncrease(address(lock), 5);
        vm.warp(block.timestamp + BUYBACK_CONFIG_DELAY);
        executor.executeBatchCapIncrease(address(lock), 5);
        assertEq(executor.maxBatchIn(address(lock)), 5);
        assertEq(executor.opReadyAt(id), 0);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotScheduled.selector, id));
        executor.executeBatchCapIncrease(address(lock), 5);
        vm.stopPrank();
    }

    function test_capsAndSlippage_increaseDelayed_decreaseInstant() public {
        vm.startPrank(admin);
        executor.lowerBatchCap(address(usdc), 10);
        assertEq(executor.maxBatchIn(address(usdc)), 10);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotADecrease.selector, 10, 11));
        executor.lowerBatchCap(address(usdc), 11);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotAnIncrease.selector, 10, 10));
        executor.scheduleBatchCapIncrease(address(usdc), 10);
        executor.lowerMaxSlippage(100);
        assertEq(executor.maxSlippageBps(), 100);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotADecrease.selector, 100, 101));
        executor.lowerMaxSlippage(101);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotAnIncrease.selector, 100, 100));
        executor.scheduleMaxSlippageIncrease(100);
        executor.scheduleMaxSlippageIncrease(500);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotReady.selector, executor.slippageOpId(500), block.timestamp + BUYBACK_CONFIG_DELAY));
        executor.executeMaxSlippageIncrease(500);
        vm.stopPrank();
        // guardian can tighten too
        vm.prank(buybackGuardian);
        executor.lowerBatchCap(address(usdc), 0);
        assertEq(executor.maxBatchIn(address(usdc)), 0);
    }

    function test_marketWindowAndPoolChecks() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidTwapWindow.selector, 10 minutes - 1));
        executor.scheduleMarket(address(1), address(usdc), address(usdcPool), 10 minutes - 1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidTwapWindow.selector, 1 days + 1));
        executor.scheduleMarket(address(1), address(usdc), address(usdcPool), 1 days + 1);
        bytes32 id = executor.scheduleMarket(address(1), address(usdc), address(usdcPool), 0);
        assertEq(id, executor.marketOpId(address(1), address(usdc), address(usdcPool), 30 minutes), "0 = default 30 min");
        vm.expectRevert(BuybackExecutor.AssetIsLock.selector);
        executor.scheduleMarket(address(1), address(lock), address(usdcPool), 0);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.PoolHasNoCode.selector, address(0xdead)));
        executor.scheduleMarket(address(1), address(usdc), address(0xdead), 0);
        // usdc pool cannot back a weth or native market
        vm.expectRevert(
            abi.encodeWithSelector(BuybackExecutor.PoolPairMismatch.selector, address(usdcPool), usdcPool.token0(), usdcPool.token1())
        );
        executor.scheduleMarket(address(1), NATIVE, address(usdcPool), 0);
        vm.stopPrank();

        // No wrapped native configured: native markets cannot exist.
        BuybackExecutor e = new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 100, address(0), address(0), 2 days, noInitialConfig());
        vm.startPrank(admin);
        e.grantRole(e.MARKET_MANAGER_ROLE(), admin);
        e.grantRole(e.BUYBACK_GUARDIAN_ROLE(), buybackGuardian);
        vm.expectRevert(BuybackExecutor.NoWrappedNative.selector);
        e.scheduleMarket(address(1), NATIVE, address(wethPool), 0);
        // Without a factory the canonical check is skipped: a right-pair pool not known to any factory is
        // accepted. Only the delay + guardian protect such a deployment (documented residual risk).
        MockV3OraclePool unregistered = new MockV3OraclePool(address(usdc), address(lock), 3000, 0, uint32(block.timestamp - 1 days), 10);
        e.scheduleMarket(address(1), address(usdc), address(unregistered), 0);
        vm.stopPrank();
    }

    function test_executeMarket_revalidates_andRepoint_andRevoke() public {
        MockV3OraclePool p2 = new MockV3OraclePool(address(usdc), address(lock), 100, _marketTick(address(usdc)), uint32(block.timestamp - 30 days), 100);
        v3Factory.setPool(address(usdc), address(lock), 100, address(p2));
        vm.prank(admin);
        executor.scheduleMarket(address(market), address(usdc), address(p2), 0);
        // the factory entry is replaced during the delay: execution re-checks and refuses
        v3Factory.setPool(address(usdc), address(lock), 100, address(0xbeef));
        vm.warp(block.timestamp + BUYBACK_CONFIG_DELAY);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.PoolNotCanonical.selector, address(p2), address(0xbeef)));
        executor.executeMarket(address(market), address(usdc), address(p2), 0);
        v3Factory.setPool(address(usdc), address(lock), 100, address(p2));
        vm.prank(admin);
        executor.executeMarket(address(market), address(usdc), address(p2), 0);
        (address pool, uint32 w,) = executor.markets(address(market), address(usdc));
        assertEq(pool, address(p2));
        assertEq(w, 30 minutes);
        assertEq(executor.marketCount(address(market)), 3, "re-pointing does not add a market");
        vm.prank(buybackGuardian);
        executor.revokeMarket(address(market), address(usdc));
        assertEq(executor.marketCount(address(market)), 2);
        assertTrue(executor.allowedAdapter(address(market)));
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MarketNotApproved.selector, address(market), address(usdc)));
        vm.prank(admin);
        executor.revokeMarket(address(market), address(usdc));
    }

    function test_cancel_permissions() public {
        vm.prank(admin);
        bytes32 id = executor.scheduleKeeperGrant(stranger);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.Unauthorized.selector, stranger));
        executor.cancel(id);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.Unauthorized.selector, keeper));
        executor.cancel(id);
        vm.prank(buybackGuardian);
        executor.cancel(id);
        vm.prank(buybackGuardian);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotScheduled.selector, id));
        executor.cancel(id);
    }

    function test_pause_instant_onlyGuardianUnpauses() public {
        vm.prank(admin); // market manager
        executor.pause();
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.prank(keeper);
        vm.expectRevert(BuybackExecutor.BuybacksPaused.selector);
        executor.executeBuyback(q);
        vm.prank(keeper);
        vm.expectRevert(BuybackExecutor.BuybacksPaused.selector);
        executor.forwardReservedLock(1);
        bytes32 g = executor.BUYBACK_GUARDIAN_ROLE();
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, g, admin));
        executor.unpause();
        vm.prank(buybackGuardian);
        executor.unpause();
        vm.prank(keeper);
        (bool ok,) = executor.executeBuyback(q);
        assertTrue(ok);
    }

    function test_keeper_grantDelayed_revokeInstant_byGuardian() public {
        bytes32 k = executor.KEEPER_ROLE();
        vm.prank(admin);
        vm.expectRevert(BuybackExecutor.KeeperGrantIsDelayed.selector);
        executor.grantRole(k, stranger);
        vm.prank(admin);
        executor.scheduleKeeperGrant(stranger);
        vm.warp(block.timestamp + BUYBACK_CONFIG_DELAY);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        executor.executeKeeperGrant(stranger);
        vm.prank(admin);
        executor.executeKeeperGrant(stranger);
        assertTrue(executor.hasRole(k, stranger));
        vm.prank(buybackGuardian);
        executor.revokeRole(k, stranger);
        assertFalse(executor.hasRole(k, stranger));
        vm.prank(admin);
        executor.revokeRole(k, keeper);
        assertFalse(executor.hasRole(k, keeper));
    }

    function test_guardianSet_selfGoverning() public {
        bytes32 g = executor.BUYBACK_GUARDIAN_ROLE();
        address g2 = makeAddr("g2");
        assertEq(executor.guardianCount(), 1);
        vm.prank(buybackGuardian);
        executor.grantRole(g, g2);
        assertEq(executor.guardianCount(), 2);
        vm.prank(g2);
        executor.revokeRole(g, buybackGuardian);
        assertEq(executor.guardianCount(), 1);
        vm.prank(admin);
        bytes32 id = executor.scheduleBatchCapIncrease(address(lock), 1);
        vm.prank(g2);
        executor.renounceRole(g);
        assertEq(executor.guardianCount(), 0);
        // With no guardian left, nothing scheduled can execute and nothing new can be scheduled.
        vm.warp(block.timestamp + BUYBACK_CONFIG_DELAY);
        vm.startPrank(admin);
        vm.expectRevert(BuybackExecutor.NoGuardian.selector);
        executor.executeBatchCapIncrease(address(lock), 1);
        vm.expectRevert(BuybackExecutor.NoGuardian.selector);
        executor.scheduleKeeperGrant(stranger);
        // The admin may seed a new guardian only now that none exists.
        executor.grantRole(g, g2);
        vm.stopPrank();
        assertEq(executor.guardianCount(), 1);
        assertGt(executor.opReadyAt(id), 0);
    }
}
