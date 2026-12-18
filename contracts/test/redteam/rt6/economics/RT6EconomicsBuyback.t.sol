// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../../../economics/utils/EconomicsFixture.sol";
import {BuybackExecutor} from "../../../../src/economics/BuybackExecutor.sol";
import {V3TwapOracle} from "../../../../src/economics/lib/V3TwapOracle.sol";
import {MockERC20} from "../../../../src/mocks/MockERC20.sol";
import {MockV3OraclePool} from "../../../../src/mocks/MockV3OraclePool.sol";
import {MockMarketAdapter} from "../../../../src/mocks/MockMarketAdapter.sol";

/// RT6 economics go-live review: PoCs against the undeployed BuybackExecutor (mock pools; the real-pool versions are
/// in RT6EconomicsFork.t.sol).
contract RT6EconomicsBuybackTest is EconomicsFixture {
    // ------------------------------------------------------------------ RT6-E-01
    // A reference pool whose oracle ring holds fewer slots than the TWAP window (seconds) can be wrapped by anyone:
    // a v3 pool writes at most one observation per second, so N slots can be refilled in N seconds with one tick-moving
    // swap (or in-range mint) per second. Afterwards the oldest observation is younger than the window and every
    // buyback reverts ObservationHistoryTooShort (no fallback), until the history refills. The live $LOCK / WETH pool has
    // 1,000 slots for the configured 1,800 s window. Fix: the deploy script grows observationCardinalityNext to
    // window + 120 (permissionless Uniswap call) and its checks require it.

    function _spam(MockV3OraclePool pool, uint256 seconds_) internal {
        int24 t = _marketTick(address(weth));
        for (uint256 i = 0; i < seconds_; ++i) {
            vm.warp(block.timestamp + 1);
            pool.setTick(i % 2 == 0 ? t + 1 : t); // a dust swap that crosses one tick, once per second
        }
    }

    function test_E01_ringShorterThanWindow_isWrappedByOneSwapPerSecond() public {
        assertEq(wethPool.cardinality(), 1000, "like the live $LOCK pool: 1,000 slots");
        executor.twapFloor(address(market), address(weth), 1e18); // fine before
        _spam(wethPool, 1000); // ~17 minutes of one dust swap per second
        vm.expectRevert(abi.encodeWithSelector(V3TwapOracle.ObservationHistoryTooShort.selector, uint32(999), uint32(1800)));
        executor.twapFloor(address(market), address(weth), 1e18);
    }

    function test_E01_fixed_ringOfWindowPlusMargin_cannotBeWrapped() public {
        wethPool.setCardinality(1800 + 120); // what the deploy script now sets (HISTORY_MARGIN = 120)
        _spam(wethPool, 4000); // spam for over an hour
        (uint256 twapOut,) = executor.twapFloor(address(market), address(weth), 1e18);
        assertGt(twapOut, 0, "a ring of N slots always reaches N-1 seconds back");
    }

    // ------------------------------------------------------------------ RT6-E-02
    // Routed markets accepted ANY intermediate token: with a token of their own, whoever creates the two canonical
    // pools ($LOCK / MID and input / MID) sets both reference prices, and no arbitrage can correct a worthless token.
    // Combined with the market-manager role (here the same wallet as the guardian, so no independent veto) that is a
    // route to fill every buyback at an attacker-chosen price. Fix: mid must be WRAPPED_NATIVE or a registry buyback
    // input, at schedule, execute and in the constructor.

    function _fakeRoute() internal returns (MockERC20 fake, MockV3OraclePool lockPool, MockV3OraclePool hop) {
        fake = new MockERC20("Attacker mid (test)", "MID", 18);
        // Prices chosen by the creator: 1 USDC -> 1e-6 MID -> 1 wei LOCK. The TWAP floor would be ~0.
        lockPool = new MockV3OraclePool(address(fake), address(lock), 3000, 0, uint32(block.timestamp - 30 days), 1000);
        hop = new MockV3OraclePool(address(usdc), address(fake), 3000, 0, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(fake), address(lock), 3000, address(lockPool));
        v3Factory.setPool(address(usdc), address(fake), 3000, address(hop));
    }

    function test_E02_routedMarket_refusesArbitraryIntermediateToken() public {
        (MockERC20 fake, MockV3OraclePool lockPool, MockV3OraclePool hop) = _fakeRoute();
        vm.prank(admin); // market manager
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MidNotAllowed.selector, address(fake)));
        executor.scheduleRoutedMarket(address(market), address(usdc), address(lockPool), address(hop), 1800);

        // Constructor path too.
        BuybackExecutor.InitialConfig memory c;
        c.guardian = buybackGuardian;
        c.markets = new BuybackExecutor.InitialMarket[](1);
        c.markets[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(lockPool), address(hop), 1800);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MidNotAllowed.selector, address(fake)));
        new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 100, address(v3Factory), address(weth), 2 days, c);
    }

    function test_E02_routedMarket_wrappedNativeMidStillWorks() public {
        MockV3OraclePool hop = new MockV3OraclePool(address(usdc), address(weth), 500, 0, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(usdc), address(weth), 500, address(hop));
        vm.prank(admin);
        executor.scheduleRoutedMarket(address(market), address(usdc), address(wethPool), address(hop), 1800);
    }

    function test_E02_routedMarket_registryInputMidAllowed_delistedMidRefusedAtExecute() public {
        // usdc is a registry buyback input: a NATIVE -> USDC -> $LOCK route is acceptable.
        MockV3OraclePool hop = new MockV3OraclePool(address(weth), address(usdc), 500, 0, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(weth), address(usdc), 500, address(hop));
        vm.prank(admin);
        executor.scheduleRoutedMarket(address(market), NATIVE, address(usdcPool), address(hop), 1800);
        // If the mid stops being a buyback input before execution, execution refuses.
        vm.prank(admin);
        registry.delistAsset(address(usdc));
        vm.warp(block.timestamp + 2 days);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MidNotAllowed.selector, address(usdc)));
        executor.executeRoutedMarket(address(market), NATIVE, address(usdcPool), address(hop), 1800);
    }

    // ------------------------------------------------------------------ RT6-E-03 (settlement planner)
    // The planner raised minOut to EXACTLY the TWAP floor read when planning (it is above the 1%-below-quote bound in
    // the common case: the quote includes price impact, the floor does not). The executor recomputes the floor in the
    // executing block; whenever the 30-minute mean tick drifts toward more $LOCK per input in the minutes the keeper
    // takes to sign, the whole transaction reverts BelowTwapFloor. Fix (services/settlement/src/buyback.ts): 25 bps
    // headroom above the floor when it fits under the quote.

    function _plannerMinOut(uint256 quotedOut, uint256 floor, uint256 headroomBps) internal view returns (uint256 minOut) {
        minOut = quotedOut * (10_000 - executor.maxSlippageBps()) / 10_000;
        if (minOut < floor) {
            uint256 padded = (floor * (10_000 + headroomBps) + 9_999) / 10_000;
            minOut = padded <= quotedOut ? padded : floor;
        }
    }

    function _driftSetup() internal returns (uint256 amountIn) {
        _collectAndSettle(address(weth), 10e18);
        amountIn = 1e18;
        // 15 minutes ago the price moved 100 ticks toward more $LOCK per WETH; the mean is still catching up.
        int24 t = _marketTick(address(weth));
        wethPool.setTick(address(weth) < address(lock) ? t + 100 : t - 100);
        vm.warp(block.timestamp + 15 minutes);
    }

    function _plan(uint256 amountIn, uint256 headroomBps) internal view returns (BuybackExecutor.Quote memory q) {
        q = _quote(address(weth), amountIn);
        (, uint256 floor) = executor.twapFloor(address(market), address(weth), amountIn);
        q.minOut = _plannerMinOut(q.quotedOut, floor, headroomBps);
        q.expiry = uint64(block.timestamp + 5 minutes);
    }

    function test_E03_minOutAtExactFloor_revertsOneMinuteLater() public {
        uint256 amountIn = _driftSetup();
        BuybackExecutor.Quote memory q = _plan(amountIn, 0); // the old planner
        (, uint256 floorAtPlan) = executor.twapFloor(address(market), address(weth), amountIn);
        assertEq(q.minOut, floorAtPlan, "old planner: minOut == floor");
        vm.warp(block.timestamp + 1 minutes); // the keeper signs a minute later
        (, uint256 floorAtExec) = executor.twapFloor(address(market), address(weth), amountIn);
        assertGt(floorAtExec, floorAtPlan);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BelowTwapFloor.selector, q.minOut, floorAtExec));
        executor.executeBuyback(q);
    }

    function test_E03_fixed_headroomSurvivesTheDrift() public {
        uint256 amountIn = _driftSetup();
        BuybackExecutor.Quote memory q = _plan(amountIn, 25);
        vm.warp(block.timestamp + 4 minutes);
        vm.prank(keeper);
        (bool ok,) = executor.executeBuyback(q);
        assertTrue(ok, "filled");
    }

    // ------------------------------------------------------------------ RT6-E-04 (residual, configuration)
    // The executor cannot tell which canonical pool of a pair is "the" market: anyone can create $LOCK / WETH at an
    // unused fee tier and seed it at any price. A market manager can point a market at such a pool (2-day delay) and
    // then fill buybacks at that price. The only checks are the public delay and the guardian's veto; with
    // economics.config.json both roles (and keeper and admin) are one wallet, so a single leaked key is enough.
    // Not fixed in code (a pool pin would remove the ability to follow liquidity); plan-economics.mjs now warns and
    // the runbook recommends a separate guardian (Safe). This test documents the residual risk.
    function test_E04_residual_sameWalletManagerAndKeeper_canPriceBuybacksOffItsOwnPool() public {
        address one = admin; // market manager (fixture) ...
        vm.prank(one);
        executor.scheduleKeeperGrant(one); // ... and keeper
        // An attacker-created canonical $LOCK / WETH pool at the unused 0.05% tier, seeded at 1/10 of the price.
        int24 t = _marketTick(address(weth));
        int24 cheap = address(weth) < address(lock) ? t - 23_027 : t + 23_027; // 1.0001^23027 ~ 10
        MockV3OraclePool own = new MockV3OraclePool(address(weth), address(lock), 500, cheap, uint32(block.timestamp - 1 hours), 4000);
        v3Factory.setPool(address(weth), address(lock), 500, address(own));
        MockMarketAdapter evil = new MockMarketAdapter(0.2e18); // pays 0.2 $LOCK per WETH (fair: 2)
        vm.prank(one);
        executor.scheduleMarket(address(evil), address(weth), address(own), 1800);
        vm.warp(block.timestamp + 2 days); // nobody else holds the guardian veto in the go-live config
        vm.startPrank(one);
        executor.executeMarket(address(evil), address(weth), address(own), 1800);
        executor.executeKeeperGrant(one);
        vm.stopPrank();
        _collectAndSettle(address(weth), 10e18);
        BuybackExecutor.Quote memory q = BuybackExecutor.Quote({
            adapter: address(evil),
            assetIn: address(weth),
            amountIn: 1e18,
            quotedOut: 0.2e18,
            minOut: 0.194e18,
            issuedAt: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 5 minutes)
        });
        vm.prank(one);
        (bool ok,) = executor.executeBuyback(q);
        assertTrue(ok, "filled at a tenth of the fair price: the delay and the veto are the only defence");
    }
}
