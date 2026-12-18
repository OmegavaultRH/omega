// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../utils/EconomicsFixture.sol";
import {BuybackReserve} from "../../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../../src/economics/BurnVerifier.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RewardDistributor} from "../../../src/economics/RewardDistributor.sol";
import {TeamTreasuryLedger} from "../../../src/economics/TeamTreasuryLedger.sol";
import {IAllocationSink} from "../../../src/economics/interfaces/IAllocationSink.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockLOCK} from "../../../src/mocks/MockLOCK.sol";
import {MockV3OraclePool} from "../../../src/mocks/MockV3OraclePool.sol";
import {Roles} from "../../../src/economics/lib/Roles.sol";
import {V3TwapOracle} from "../../../src/economics/lib/V3TwapOracle.sol";
import {AmmAdapter, ThiefAdapter, ReturnBombAdapter, WrongHolderBurnLOCK, ReMintBurnLOCK} from "./RedTeamMocks.sol";

/// Red team — 40% bucket: reserve, executor, burn verifier.
contract RT_BuybackTest is EconomicsFixture {
    address internal attacker = makeAddr("attacker");

    function _q(address adapter, address asset, uint256 amountIn, uint256 quotedOut, uint256 minOut)
        internal
        view
        returns (BuybackExecutor.Quote memory)
    {
        return BuybackExecutor.Quote({
            adapter: adapter,
            assetIn: asset,
            amountIn: amountIn,
            quotedOut: quotedOut,
            minOut: minOut,
            issuedAt: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 5 minutes)
        });
    }

    // ------------------------------------------------------------------ RT-03 (confirmed, fixed)

    /// Late-binding window on the reserve: if the 40% can accrue before `bindExecutor`, the admin can
    /// later bind an EOA as "executor" and release the whole reserve to itself.
    function test_RT03_noReserveCreditBeforeExecutorBound() public {
        // Fresh stack whose reserve has no executor yet.
        FeeCollector c = new FeeCollector(admin, registry);
        BuybackReserve r = new BuybackReserve(admin);
        RewardDistributor d = new RewardDistributor(admin, CHALLENGE_WINDOW, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        TeamTreasuryLedger t = new TeamTreasuryLedger(admin, TEAM_TIMELOCK);
        RevenueRouter rr = new RevenueRouter(
            c, IAllocationSink(address(r)), IAllocationSink(address(d)), IAllocationSink(address(t)), SETTLEMENT_DELAY
        );
        vm.startPrank(admin);
        c.bindRouter(address(rr));
        r.bindRouter(address(rr));
        d.bindRouter(address(rr));
        t.bindRouter(address(rr));
        c.grantRole(c.PRODUCT_MANAGER_ROLE(), admin);
        c.registerProduct(SWAP, swapAdapter, bytes32(0));
        vm.stopPrank();
        usdc.mint(swapAdapter, 1_000_000);
        vm.startPrank(swapAdapter);
        usdc.approve(address(c), 1_000_000);
        (bytes32 k,) = c.collect(SWAP, bytes32(uint256(1)), address(usdc), 1_000_000);
        vm.stopPrank();
        vm.warp(block.timestamp + SETTLEMENT_DELAY);

        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("ExecutorNotBound()"))));
        rr.settle(address(usdc), _one(k));
        assertEq(r.accounted(address(usdc)), 0);

        // Had it been credited, this is what the late binding would have allowed:
        vm.prank(admin);
        r.bindExecutor(attacker);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(BuybackReserve.ExceedsReserve.selector, 400_000, 0));
        r.release(address(usdc), 400_000);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    // ------------------------------------------------------------------ RT-06 (fixed: TWAP floor + delay)

    /// Original PoC: a compromised admin (or a colluding keeper + market manager) allowlists a thief adapter
    /// and quotes quotedOut = 1, taking amountIn for 1 wei of LOCK. Worst case now: the attacker holds
    /// DEFAULT_ADMIN + MARKET_MANAGER + KEEPER, and the guardian does NOT veto within the delay. The thief
    /// market still has to be scheduled with a canonical $LOCK/USDC reference pool, and the 1-wei quote reverts
    /// against the TWAP floor. Funds stay reserved.
    function test_RT06_fakeMarketFakeQuote_revertsOnTwapFloor() public {
        _collectAndSettle(address(usdc), 10_000_000); // reserve: 4_000_000
        ThiefAdapter thief = new ThiefAdapter(MockERC20(address(lock)), attacker);
        _approveMarket(address(thief), address(usdc), address(usdcPool)); // full delay, no veto
        vm.prank(admin);
        executor.lowerBatchCap(address(usdc), 1_000_000);
        (uint256 twapOut, uint256 floor) = executor.twapFloor(address(thief), address(usdc), 1_000_000);
        assertGt(twapOut, 1_990_000);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BelowTwapFloor.selector, 1, floor));
        executor.executeBuyback(_q(address(thief), address(usdc), 1_000_000, 1, 1));
        assertEq(usdc.balanceOf(attacker), 0, "no input diverted");
        assertEq(reserve.reserved(address(usdc)), 4_000_000, "funds stay reserved");
        assertEq(executor.attemptCount(), 0);
    }

    /// The bound that is left: an adapter that steals the input but delivers at least the TWAP floor in
    /// $LOCK leaves the reserve with >= (1 - maxSlippageBps) of the TWAP value. The maximum shortfall per call
    /// is maxSlippageBps of the TWAP quote, not the whole batch.
    function test_RT06_residual_boundedBySlippageOfTwap() public {
        _collectAndSettle(address(usdc), 10_000_000);
        ThiefAdapter thief = new ThiefAdapter(MockERC20(address(lock)), attacker);
        _approveMarket(address(thief), address(usdc), address(usdcPool));
        (uint256 twapOut, uint256 floor) = executor.twapFloor(address(thief), address(usdc), 1_000_000);
        assertEq(floor, twapOut * (10_000 - MAX_SLIPPAGE) / 10_000);
        vm.prank(keeper);
        (bool ok, uint256 pid) = executor.executeBuyback(_q(address(thief), address(usdc), 1_000_000, floor, floor));
        assertTrue(ok);
        assertEq(executor.getPurchase(pid).lockOut, floor, "reserve received the TWAP floor in LOCK");
        assertGe(executor.getPurchase(pid).lockOut, twapOut * (10_000 - MAX_SLIPPAGE) / 10_000);
        assertEq(reserve.reserved(address(usdc)), 3_000_000);
    }

    /// The delay path: a compromised admin cannot grant a keeper or approve a market instantly, cannot remove or
    /// out-vote the guardian, and the guardian's cancel kills the scheduled market. Fake reference pools are
    /// rejected at scheduling (wrong pair; right pair but not the factory's canonical pool).
    function test_RT06_delayAndGuardianVeto() public {
        ThiefAdapter thief = new ThiefAdapter(MockERC20(address(lock)), attacker);
        bytes32 keeperRole = executor.KEEPER_ROLE();
        bytes32 g = executor.BUYBACK_GUARDIAN_ROLE();
        vm.startPrank(admin);
        vm.expectRevert(BuybackExecutor.KeeperGrantIsDelayed.selector);
        executor.grantRole(keeperRole, attacker);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, g, admin));
        executor.revokeRole(g, buybackGuardian);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, g, admin));
        executor.grantRole(g, attacker);

        // fake pools
        MockERC20 fakeLock = new MockERC20("fake", "fLOCK", 18);
        MockV3OraclePool wrongPair = new MockV3OraclePool(address(usdc), address(fakeLock), 3000, 0, uint32(block.timestamp - 1 days), 100);
        vm.expectRevert(
            abi.encodeWithSelector(BuybackExecutor.PoolPairMismatch.selector, address(wrongPair), wrongPair.token0(), wrongPair.token1())
        );
        executor.scheduleMarket(address(thief), address(usdc), address(wrongPair), 0);
        MockV3OraclePool rogue = new MockV3OraclePool(address(usdc), address(lock), 3000, -200_000, uint32(block.timestamp - 1 days), 100);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.PoolNotCanonical.selector, address(rogue), address(usdcPool)));
        executor.scheduleMarket(address(thief), address(usdc), address(rogue), 0);

        bytes32 mId = executor.scheduleMarket(address(thief), address(usdc), address(usdcPool), 0);
        bytes32 kId = executor.scheduleKeeperGrant(attacker);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotReady.selector, mId, block.timestamp + BUYBACK_CONFIG_DELAY));
        executor.executeMarket(address(thief), address(usdc), address(usdcPool), 0);
        vm.stopPrank();

        vm.startPrank(buybackGuardian);
        executor.cancel(mId);
        executor.cancel(kId);
        vm.stopPrank();
        vm.warp(block.timestamp + BUYBACK_CONFIG_DELAY);
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotScheduled.selector, mId));
        executor.executeMarket(address(thief), address(usdc), address(usdcPool), 0);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotScheduled.selector, kId));
        executor.executeKeeperGrant(attacker);
        vm.stopPrank();
        assertFalse(executor.hasRole(keeperRole, attacker));
        assertFalse(executor.allowedAdapter(address(thief)));
    }

    // ------------------------------------------------------------------ RT-07 (fixed: TWAP floor)

    /// Sandwich: the attacker front-runs, moving both the AMM and the reference pool's spot price in the same
    /// block. A keeper quote that reflects the manipulated price now reverts on the TWAP floor (the 30-minute
    /// mean tick has not moved). The honest quote still fails as a market failure and keeps the funds.
    function test_RT07_sandwichBeyondBoundReverts() public {
        _collectAndSettle(address(usdc), 10_000_000); // reserve: 4_000_000
        AmmAdapter amm = new AmmAdapter(usdc, MockERC20(address(lock)), 100_000_000, 100_000_000);
        // Reference pool for this market: same 1:1 price as the AMM (tick 0), fee tier 500.
        MockV3OraclePool ref = new MockV3OraclePool(address(usdc), address(lock), 500, 0, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(usdc), address(lock), 500, address(ref));
        _approveMarket(address(amm), address(usdc), address(ref));

        uint256 amountIn = 1_000_000;
        uint256 honestOut = amm.quoteExactIn(address(usdc), address(lock), amountIn);

        // Front-run: buys LOCK with usdc, moving the price; the reference pool's spot moves with it.
        usdc.mint(attacker, 50_000_000);
        vm.startPrank(attacker);
        usdc.approve(address(amm), type(uint256).max);
        amm.swapExactIn(address(usdc), address(lock), 50_000_000, 0, attacker, block.timestamp);
        vm.stopPrank();
        ref.setTick(address(usdc) < address(lock) ? int24(-8110) : int24(8110)); // ~ -55% LOCK per usdc, spot only

        // Honest quote taken before the front-run: market failure, funds kept (unchanged behaviour).
        vm.prank(keeper);
        (bool ok1,) = executor.executeBuyback(_q(address(amm), address(usdc), amountIn, honestOut, honestOut * 99 / 100));
        assertFalse(ok1, "honest quote protects the reserve");
        assertEq(reserve.reserved(address(usdc)), 4_000_000);

        // Manipulated quote: used to pass every check; now reverts on the TWAP floor.
        uint256 manipulated = amm.quoteExactIn(address(usdc), address(lock), amountIn);
        assertLt(manipulated * 2, honestOut);
        (, uint256 floor) = executor.twapFloor(address(amm), address(usdc), amountIn);
        assertEq(floor, (amountIn * (1e6 - 500) / 1e6) * (10_000 - MAX_SLIPPAGE) / 10_000, "TWAP (net of the 0.05% fee) ignores the same-block spot move");
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BelowTwapFloor.selector, manipulated, floor));
        executor.executeBuyback(_q(address(amm), address(usdc), amountIn, manipulated, manipulated));
        assertEq(reserve.reserved(address(usdc)), 4_000_000);
        assertEq(executor.purchaseCount(), 0);
    }

    /// Manipulated short history: a fresh pool (history shorter than the window) reverts, including a
    /// non-conforming pool whose observe() would silently extrapolate. Cardinality 1 with a swap in this
    /// block (history = 0 s) reverts too. No fallback to spot.
    function test_RT07_shortHistoryReverts() public {
        _collectAndSettle(address(usdc), 10_000_000);
        // Fresh pool, 5 minutes of history, manipulated price.
        MockV3OraclePool fresh = new MockV3OraclePool(address(usdc), address(lock), 100, -50_000, uint32(block.timestamp - 5 minutes), 1000);
        v3Factory.setPool(address(usdc), address(lock), 100, address(fresh));
        AmmAdapter amm = new AmmAdapter(usdc, MockERC20(address(lock)), 100_000_000, 100_000_000);
        _approveMarket(address(amm), address(usdc), address(fresh));
        uint256 q = amm.quoteExactIn(address(usdc), address(lock), 1_000);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(V3TwapOracle.ObservationHistoryTooShort.selector, 5 minutes, BUYBACK_TWAP_WINDOW));
        executor.executeBuyback(_q(address(amm), address(usdc), 1_000, q, q));

        fresh.setStrictObserve(false); // would extrapolate: our own check still refuses
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(V3TwapOracle.ObservationHistoryTooShort.selector, 5 minutes, BUYBACK_TWAP_WINDOW));
        executor.executeBuyback(_q(address(amm), address(usdc), 1_000, q, q));

        // Old pool but cardinality 1: a swap in this block overwrites the only observation.
        fresh.setStrictObserve(true);
        vm.warp(block.timestamp + 1 hours);
        fresh.setCardinality(1);
        fresh.setTick(-50_001);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(V3TwapOracle.ObservationHistoryTooShort.selector, 0, BUYBACK_TWAP_WINDOW));
        executor.executeBuyback(_q(address(amm), address(usdc), 1_000, q, q));
        assertEq(reserve.reserved(address(usdc)), 4_000_000);
    }

    /// Manipulation that is HELD inside the window moves the mean tick only by (held seconds / window) of the
    /// tick move: holding a -55% spot price for 60 s of a 1,800 s window moves the floor by ~2.7%, and the
    /// sandwich quote (55% below) still reverts. Holding it for the whole window would move it fully; that
    /// costs the attacker the arbitrage loss of keeping the pool off-price for 30 minutes (residual risk on
    /// thin pools, see the threat model).
    function test_RT07_heldManipulationIsBoundedByWindowShare() public {
        _collectAndSettle(address(usdc), 10_000_000);
        bool usdcIs0 = address(usdc) < address(lock);
        (uint256 fair,) = executor.twapFloor(address(market), address(usdc), 1_000_000);
        int24 moved = usdcIs0 ? BUYBACK_MARKET_TICK - 8110 : -BUYBACK_MARKET_TICK + 8110;
        usdcPool.setTick(moved);
        vm.warp(block.timestamp + 60);
        usdcPool.setTick(_marketTick(address(usdc))); // released after 60 s (as a back-run would)
        (uint256 twapOut, uint256 floor) = executor.twapFloor(address(market), address(usdc), 1_000_000);
        // mean tick shift = 8110 * 60 / 1800 = 270.3 -> 271 ticks (rounded toward -inf) => ~2.7%
        assertLt(twapOut, fair);
        assertGt(twapOut * 10_000, fair * 9_720, "shift bounded by window share");
        uint256 sandwichOut = fair * 45 / 100;
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BelowTwapFloor.selector, sandwichOut, floor));
        executor.executeBuyback(_q(address(market), address(usdc), 1_000_000, sandwichOut, sandwichOut));
    }

    // ------------------------------------------------------------------ refuted: griefing / DoS

    /// Returndata gas bomb from an allowlisted adapter cannot move funds: the attempt either records a
    /// failure or reverts as a whole; the reserve is untouched either way.
    function test_RT30_returndataBombKeepsFundsReserved() public {
        _collectAndSettle(address(usdc), 1_000_000);
        ReturnBombAdapter bomb = new ReturnBombAdapter(2_000_000);
        _approveMarket(address(bomb), address(usdc), address(usdcPool));
        uint256 before = reserve.reserved(address(usdc));
        vm.prank(keeper);
        try executor.executeBuyback{gas: 8_000_000}(_q(address(bomb), address(usdc), 1_000, 2_000, 2_000)) returns (bool ok, uint256) {
            assertFalse(ok);
        } catch {}
        assertEq(reserve.reserved(address(usdc)), before);
        assertEq(usdc.balanceOf(address(executor)), 0);
    }

    // ------------------------------------------------------------------ RT-08 (confirmed low, fixed)

    /// tryBurn is permissionless. Called with just enough gas that the inner burn runs out of gas, it
    /// used to record a fake `BurnAttemptFailed` (alert noise, polluted burn-failure record). After the
    /// fix it reverts instead; with enough gas the burn succeeds. No gas value yields (false) for a
    /// burn that would have succeeded.
    function test_RT08_tryBurnOutOfGasIsNotRecordedAsFailure() public {
        _collectAndSettle(address(usdc), 1_000_000);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.prank(keeper);
        (, uint256 pid) = executor.executeBuyback(q);
        uint256 fakeFailures;
        for (uint256 g = 20_000; g < 200_000; g += 1_000) {
            uint256 snap = vm.snapshotState();
            (bool callOk, bytes memory ret) =
                address(burnVerifier).call{gas: g}(abi.encodeCall(BurnVerifier.tryBurn, (pid)));
            if (callOk) {
                (bool burned,) = abi.decode(ret, (bool, uint256));
                if (!burned) fakeFailures++;
            }
            vm.revertToState(snap);
        }
        assertEq(fakeFailures, 0, "OOG recorded as a burn failure");
        burnVerifier.tryBurn(pid);
        assertEq(burnVerifier.queuedByPurchase(pid), 0);
    }

    /// Same class as RT-08, on the executor (found while running the anvil e2e with eth_estimateGas): with just
    /// enough gas for the outer call, the inner swap ran out of gas and was recorded as a market failure
    /// (BuybackAttemptFailed). After the fix such a call reverts InsufficientGas; no gas value yields (false)
    /// for a swap that succeeds with enough gas.
    function test_RT08b_executeBuybackOutOfGasIsNotRecordedAsFailure() public {
        _collectAndSettle(address(usdc), 1_000_000);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        uint256 fakeFailures;
        uint256 successes;
        for (uint256 g = 60_000; g < 700_000; g += 1_000) {
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            (bool callOk, bytes memory ret) = address(executor).call{gas: g}(abi.encodeCall(BuybackExecutor.executeBuyback, (q)));
            if (callOk) {
                (bool bought,) = abi.decode(ret, (bool, uint256));
                if (bought) successes++;
                else fakeFailures++;
            }
            vm.revertToState(snap);
        }
        assertEq(fakeFailures, 0, "OOG recorded as a market failure");
        assertGt(successes, 0);
    }

    // ------------------------------------------------------------------ refuted: BurnVerifier false positives

    function test_RT31_burnVerifierRejectsWrongHolderBurn() public {
        address victim = makeAddr("victim");
        WrongHolderBurnLOCK w = new WrongHolderBurnLOCK(victim);
        BurnVerifier v = new BurnVerifier(admin, address(w), BurnVerifier.BurnMethod.SupplyReducingBurn);
        vm.prank(admin);
        v.bindExecutor(address(this));
        w.mint(address(v), 1_000);
        w.mint(victim, 1_000);
        v.queueBurn(1, 1_000);
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.BurnNotVerified.selector, 1_000, 1_000, 0));
        v.burn(1);
        assertEq(v.queuedByPurchase(1), 1_000);
    }

    function test_RT32_burnVerifierRejectsReMintingBurn() public {
        ReMintBurnLOCK m = new ReMintBurnLOCK();
        BurnVerifier v = new BurnVerifier(admin, address(m), BurnVerifier.BurnMethod.SupplyReducingBurn);
        vm.prank(admin);
        v.bindExecutor(address(this));
        m.mint(address(v), 1_000);
        v.queueBurn(1, 1_000);
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.BurnNotVerified.selector, 1_000, 0, 1_000));
        v.burn(1);
    }

    /// Unqueued LOCK donated to the verifier cannot be "burned" under a fake purchase id, and does not
    /// count as purchased.
    function test_RT33_donatedLockIsNotAPurchase() public {
        lock.mint(address(burnVerifier), 5e18);
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.NothingQueued.selector, 77));
        burnVerifier.burn(77);
        vm.expectRevert(BurnVerifier.NotExecutor.selector);
        burnVerifier.queueBurn(77, 5e18);
        assertEq(executor.totalLockPurchased(), 0);
        assertEq(burnVerifier.totalSupplyBurned(), 0);
    }

    /// Purchase and burn are separate records: a purchase exists with its LOCK queued before any burn,
    /// and a failed burn leaves the purchase intact and the LOCK queued.
    function test_RT34_purchaseAndBurnRecordedSeparately() public {
        _collectAndSettle(address(usdc), 1_000_000);
        BuybackExecutor.Quote memory q0 = _quote(address(usdc), 100_000);
        vm.prank(keeper);
        (bool ok, uint256 pid) = executor.executeBuyback(q0);
        assertTrue(ok);
        assertEq(executor.purchaseCount(), 1);
        assertEq(burnVerifier.burnCount(), 0);
        uint256 q = burnVerifier.queuedByPurchase(pid);
        assertGt(q, 0);
        MockLOCK(address(lock)).setBurnDisabled(true);
        (bool burned,) = burnVerifier.tryBurn(pid);
        assertFalse(burned);
        assertEq(burnVerifier.queuedByPurchase(pid), q);
        MockLOCK(address(lock)).setBurnDisabled(false);
        burnVerifier.burn(pid);
        assertEq(burnVerifier.burnCount(), 1);
        assertEq(burnVerifier.getBurn(0).purchaseId, pid);
        assertEq(executor.totalLockPurchased(), burnVerifier.totalSupplyBurned());
    }
}
