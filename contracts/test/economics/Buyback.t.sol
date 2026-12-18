// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {BurnVerifier} from "../../src/economics/BurnVerifier.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockLOCK, FakeBurnLOCK} from "../../src/mocks/MockLOCK.sol";
import {MockMarketAdapter} from "../../src/mocks/MockMarketAdapter.sol";
import {noInitialConfig} from "../../src/economics/lib/BuybackInit.sol";

contract BuybackTest is EconomicsFixture {
    function setUp() public override {
        super.setUp();
        _collectAndSettle(address(usdc), 1_000_000); // reserve 400_000
        _collectAndSettle(NATIVE, 10 ether); // reserve 4 ether
    }

    function _exec(BuybackExecutor.Quote memory q) internal returns (bool ok, uint256 id) {
        vm.prank(keeper);
        return executor.executeBuyback(q);
    }

    // ---------------------------------------------------------------- happy path

    function test_buyback_thenBurn_recordedSeparately() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectEmit(address(executor));
        emit BuybackExecutor.LockPurchased(1, 1, address(usdc), address(market), 100_000, 200_000, 200_000);
        (bool ok, uint256 pid) = _exec(q);
        assertTrue(ok);
        assertEq(pid, 1);
        assertEq(reserve.reserved(address(usdc)), 300_000);
        assertEq(reserve.totalReleased(address(usdc)), 100_000);
        BuybackExecutor.Purchase memory p = executor.getPurchase(1);
        assertEq(p.amountIn, 100_000);
        assertEq(p.lockOut, 200_000);
        assertEq(p.adapter, address(market));
        assertEq(p.attemptId, 1);
        assertEq(executor.totalSpent(address(usdc)), 100_000);
        assertEq(executor.totalLockPurchased(), 200_000);
        assertEq(executor.purchaseCount(), 1);
        assertEq(usdc.allowance(address(executor), address(market)), 0, "approval reset");
        // Purchase recorded; burn not yet.
        assertEq(burnVerifier.queuedByPurchase(1), 200_000);
        assertEq(burnVerifier.totalQueued(), 200_000);
        assertEq(burnVerifier.burnCount(), 0);

        uint256 supplyBefore = lock.totalSupply();
        vm.expectEmit(address(burnVerifier));
        emit BurnVerifier.LockBurned(0, 1, 200_000, supplyBefore, supplyBefore - 200_000);
        vm.prank(stranger); // permissionless
        burnVerifier.burn(1);
        assertEq(lock.totalSupply(), supplyBefore - 200_000);
        assertEq(lock.balanceOf(address(burnVerifier)), 0);
        assertEq(burnVerifier.totalSupplyBurned(), 200_000);
        assertEq(burnVerifier.totalIrrecoverable(), 0);
        BurnVerifier.BurnRecord memory b = burnVerifier.getBurn(0);
        assertEq(b.purchaseId, 1);
        assertEq(b.amount, 200_000);
        assertEq(uint8(b.method), uint8(BurnVerifier.BurnMethod.SupplyReducingBurn));
        assertEq(b.supplyBefore - b.supplyAfter, 200_000);
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.NothingQueued.selector, 1));
        burnVerifier.burn(1);
    }

    function test_buyback_native() public {
        (bool ok,) = _exec(_quote(NATIVE, 1 ether));
        assertTrue(ok);
        assertEq(reserve.reserved(NATIVE), 3 ether);
        assertEq(lock.balanceOf(address(burnVerifier)), 2 ether);
    }

    function test_buyback_acceptsMinOutWithinSlippage() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        q.minOut = executor.minOutFloor(q.quotedOut); // exactly 3% below
        assertEq(q.minOut, 194_000);
        (bool ok,) = _exec(q);
        assertTrue(ok);
    }

    // ---------------------------------------------------------------- validation reverts

    function test_buyback_validationReverts() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);

        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, executor.KEEPER_ROLE(), stranger));
        vm.prank(stranger);
        executor.executeBuyback(q);

        BuybackExecutor.Quote memory bad = _quote(address(usdc), 100_000);
        bad.adapter = address(0xBAD);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MarketNotApproved.selector, address(0xBAD), address(usdc)));
        _exec(bad);

        bad = _quote(address(usdc), 100_000);
        bad.issuedAt = uint64(block.timestamp + 1);
        bad.expiry = uint64(block.timestamp + 60);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.QuoteNotYetValid.selector, bad.issuedAt));
        _exec(bad);

        bad = _quote(address(usdc), 100_000);
        bad.expiry = uint64(block.timestamp + 16 minutes);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.QuoteTtlTooLong.selector, 16 minutes));
        _exec(bad);

        bad = _quote(address(usdc), 100_000);
        bad.minOut = 0;
        vm.expectRevert(BuybackExecutor.ZeroAmount.selector);
        _exec(bad);

        bad = _quote(address(usdc), 0);
        vm.expectRevert(BuybackExecutor.ZeroAmount.selector);
        _exec(bad);

        bad = _quote(address(lock), 1);
        vm.expectRevert(BuybackExecutor.AssetIsLock.selector);
        _exec(bad);

        MockERC20 other = new MockERC20("o", "o", 18);
        bad = _quote(address(other), 1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.AssetNotBuybackInput.selector, address(other)));
        _exec(bad);

        vm.prank(admin);
        executor.lowerBatchCap(address(usdc), 50_000);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ExceedsBatchCap.selector, 100_000, 50_000));
        _exec(q);
        _raiseBatchCap(address(usdc), type(uint128).max);

        bad = _quote(address(usdc), 400_001);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ExceedsReserve.selector, 400_001, 400_000));
        _exec(bad);

        bad = _quote(address(usdc), 100_000);
        bad.minOut = bad.quotedOut + 1;
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MinOutAboveQuote.selector, 200_001, 200_000));
        _exec(bad);

        bad = _quote(address(usdc), 100_000);
        bad.minOut = 193_999;
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.SlippageTooWide.selector, 193_999, 194_000));
        _exec(bad);
    }

    function test_buyback_expiredQuote() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.warp(q.expiry + 1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.QuoteExpired.selector, q.expiry, q.expiry + 1));
        _exec(q);
        assertEq(reserve.reserved(address(usdc)), 400_000);
    }

    function test_buyback_zeroBatchCapDisablesAsset() public {
        vm.prank(admin);
        executor.lowerBatchCap(address(usdc), 0);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ExceedsBatchCap.selector, 100_000, 0));
        _exec(q);
    }

    // ---------------------------------------------------------------- market failures: recorded, funds stay

    function test_market_reverts_recordedFailure() public {
        market.setMode(MockMarketAdapter.Mode.Revert);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        uint256 lockSupply = lock.totalSupply();
        (bool ok, uint256 pid) = _exec(q);
        assertFalse(ok);
        assertEq(pid, 0);
        assertEq(executor.attemptCount(), 1);
        assertEq(reserve.reserved(address(usdc)), 400_000, "funds stay reserved");
        assertEq(usdc.balanceOf(address(reserve)), 400_000);
        assertEq(usdc.balanceOf(address(executor)), 0);
        assertEq(executor.purchaseCount(), 0);
        assertEq(lock.totalSupply(), lockSupply);
        assertEq(burnVerifier.totalQueued(), 0);
    }

    function test_market_shortChange_belowMinOut() public {
        market.setMode(MockMarketAdapter.Mode.ShortChange);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectEmit(address(executor));
        emit BuybackExecutor.BuybackAttemptFailed(
            1, address(usdc), 100_000, abi.encodeWithSelector(BuybackExecutor.InsufficientOutput.selector, 160_000, 200_000)
        );
        (bool ok,) = _exec(q);
        assertFalse(ok);
        assertEq(reserve.reserved(address(usdc)), 400_000);
    }

    function test_market_lyingQuote() public {
        market.setMode(MockMarketAdapter.Mode.LyingQuote);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectEmit(address(executor));
        emit BuybackExecutor.BuybackAttemptFailed(
            1, address(usdc), 100_000, abi.encodeWithSelector(BuybackExecutor.InsufficientOutput.selector, 100_000, 200_000)
        );
        _exec(q);
        assertEq(reserve.reserved(address(usdc)), 400_000);
    }

    function test_market_partialPull_rejected() public {
        market.setMode(MockMarketAdapter.Mode.PartialPull);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectEmit(address(executor));
        emit BuybackExecutor.BuybackAttemptFailed(
            1, address(usdc), 100_000, abi.encodeWithSelector(BuybackExecutor.InputNotFullyConsumed.selector, 50_000)
        );
        _exec(q);
        assertEq(reserve.reserved(address(usdc)), 400_000);
    }

    function test_market_thinLiquidity() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        market.setRate(1e18); // market moved after quote: now 100_000 out
        vm.expectEmit(address(executor));
        emit BuybackExecutor.BuybackAttemptFailed(
            1, address(usdc), 100_000, abi.encodeWithSelector(BuybackExecutor.InsufficientLiquidity.selector, 100_000, 200_000)
        );
        _exec(q);
        assertEq(reserve.reserved(address(usdc)), 400_000);
    }

    function test_market_failureThenRetrySucceeds() public {
        market.setMode(MockMarketAdapter.Mode.Revert);
        (bool ok,) = _exec(_quote(address(usdc), 100_000));
        assertFalse(ok);
        market.setMode(MockMarketAdapter.Mode.Honest);
        (ok,) = _exec(_quote(address(usdc), 100_000));
        assertTrue(ok);
        assertEq(executor.attemptCount(), 2);
        assertEq(executor.getPurchase(1).attemptId, 2);
    }

    function test_noMarket_fundsStayReserved() public {
        vm.prank(admin);
        executor.revokeMarket(address(market), address(usdc));
        BuybackExecutor.Quote memory q = _quote(address(usdc), 100_000);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.MarketNotApproved.selector, address(market), address(usdc)));
        _exec(q);
        vm.warp(block.timestamp + 365 days);
        assertEq(reserve.reserved(address(usdc)), 400_000);
        assertEq(usdc.balanceOf(address(reserve)), 400_000);
    }

    // ---------------------------------------------------------------- direct $LOCK fees

    function test_forwardReservedLock() public {
        vm.startPrank(admin);
        registry.listAsset(address(lock), AssetRegistry.TokenClass.StandardERC20, 3);
        vm.stopPrank();
        _raiseBatchCap(address(lock), 1e30);
        _collectAndSettle(address(lock), 1_000e18); // 400 LOCK reserved
        uint256 supply = lock.totalSupply();
        vm.prank(keeper);
        uint256 pid = executor.forwardReservedLock(400e18);
        BuybackExecutor.Purchase memory p = executor.getPurchase(pid);
        assertEq(p.adapter, address(0));
        assertEq(p.amountIn, p.lockOut);
        burnVerifier.burn(pid);
        assertEq(lock.totalSupply(), supply - 400e18);
    }

    function test_forwardReservedLock_reverts() public {
        vm.prank(keeper);
        vm.expectRevert(BuybackExecutor.ZeroAmount.selector);
        executor.forwardReservedLock(0);
        vm.prank(keeper);
        vm.expectRevert(BuybackExecutor.LockNotBuybackInput.selector);
        executor.forwardReservedLock(1);
        vm.prank(admin);
        registry.listAsset(address(lock), AssetRegistry.TokenClass.StandardERC20, 3);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ExceedsBatchCap.selector, 1, 0));
        executor.forwardReservedLock(1);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, executor.KEEPER_ROLE(), stranger));
        vm.prank(stranger);
        executor.forwardReservedLock(1);
    }

    // ---------------------------------------------------------------- admin bounds

    function test_admin_bounds() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidSlippage.selector, 1001));
        executor.scheduleMaxSlippageIncrease(1001);
        executor.scheduleMaxSlippageIncrease(1000);
        vm.warp(block.timestamp + BUYBACK_CONFIG_DELAY);
        executor.executeMaxSlippageIncrease(1000);
        assertEq(executor.maxSlippageBps(), 1000);
        vm.expectRevert(Roles.ZeroAddress.selector);
        executor.scheduleMarket(address(0), address(usdc), address(usdcPool), 0);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, executor.MARKET_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        executor.scheduleMaxSlippageIncrease(1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.Unauthorized.selector, stranger));
        vm.prank(stranger);
        executor.lowerMaxSlippage(1);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, executor.MARKET_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        executor.scheduleBatchCapIncrease(address(weth), 1);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.Unauthorized.selector, stranger));
        vm.prank(stranger);
        executor.lowerBatchCap(address(usdc), 1);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, executor.MARKET_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        executor.scheduleMarket(address(1), address(usdc), address(usdcPool), 0);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.Unauthorized.selector, stranger));
        vm.prank(stranger);
        executor.revokeMarket(address(market), address(usdc));
    }

    function test_constructor_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidSlippage.selector, 1001));
        new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 1001, address(0), address(0), 2 days, noInitialConfig());
        vm.expectRevert(Roles.ZeroAddress.selector);
        new BuybackExecutor(admin, registry, reserve, burnVerifier, address(0), 100, address(0), address(0), 2 days, noInitialConfig());
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidConfigDelay.selector, 2 days - 1));
        new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 100, address(0), address(0), 2 days - 1, noInitialConfig());
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidConfigDelay.selector, 30 days + 1));
        new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 100, address(0), address(0), 30 days + 1, noInitialConfig());
        vm.expectRevert(BuybackExecutor.AssetIsLock.selector);
        new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 100, address(0), address(lock), 2 days, noInitialConfig());
        vm.expectRevert(Roles.ZeroAddress.selector);
        new BurnVerifier(admin, address(0), BurnVerifier.BurnMethod.SupplyReducingBurn);
    }

    function test_performSwap_onlySelf() public {
        BuybackExecutor.Quote memory q = _quote(address(usdc), 1);
        vm.expectRevert(BuybackExecutor.OnlySelf.selector);
        vm.prank(keeper);
        executor.performSwap(q, 1, 0);
    }

    function test_executor_receiveOnlyFromReserve() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(executor).call{value: 1}("");
        assertFalse(ok);
    }

    // ---------------------------------------------------------------- reserve

    function test_reserve_release_reverts() public {
        vm.expectRevert(BuybackReserve.NotExecutor.selector);
        reserve.release(address(usdc), 1);
        vm.startPrank(address(executor));
        vm.expectRevert(BuybackReserve.ZeroAmount.selector);
        reserve.release(address(usdc), 0);
        vm.expectRevert(abi.encodeWithSelector(BuybackReserve.ExceedsReserve.selector, 400_001, 400_000));
        reserve.release(address(usdc), 400_001);
        vm.stopPrank();
    }

    function test_reserve_bindExecutorOnce() public {
        vm.startPrank(admin);
        vm.expectRevert(BuybackReserve.ExecutorAlreadyBound.selector);
        reserve.bindExecutor(address(1));
        BuybackReserve r = new BuybackReserve(admin);
        vm.expectRevert(Roles.ZeroAddress.selector);
        r.bindExecutor(address(0));
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- burn verifier

    function test_burn_failureKeepsQueue_thenRetry() public {
        (, uint256 pid) = _exec(_quote(address(usdc), 100_000));
        lock.setBurnDisabled(true);
        (bool ok,) = burnVerifier.tryBurn(pid);
        assertFalse(ok);
        assertEq(burnVerifier.queuedByPurchase(pid), 200_000, "still queued");
        assertEq(burnVerifier.totalQueued(), 200_000);
        lock.setBurnDisabled(false);
        (ok,) = burnVerifier.tryBurn(pid);
        assertTrue(ok);
        assertEq(burnVerifier.totalSupplyBurned(), 200_000);
    }

    function test_burnVerifier_queueGuards() public {
        vm.expectRevert(BurnVerifier.NotExecutor.selector);
        burnVerifier.queueBurn(1, 1);
        vm.startPrank(address(executor));
        vm.expectRevert(BurnVerifier.ZeroAmount.selector);
        burnVerifier.queueBurn(1, 0);
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.UnbackedQueue.selector, 0, 5));
        burnVerifier.queueBurn(1, 5);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.NothingQueued.selector, 99));
        burnVerifier.burn(99);
        vm.startPrank(admin);
        vm.expectRevert(BurnVerifier.ExecutorAlreadyBound.selector);
        burnVerifier.bindExecutor(address(1));
        vm.stopPrank();
    }

    function test_burn_rejectsFakeBurnThatKeepsSupply() public {
        FakeBurnLOCK fake = new FakeBurnLOCK();
        BurnVerifier v = new BurnVerifier(admin, address(fake), BurnVerifier.BurnMethod.SupplyReducingBurn);
        vm.prank(admin);
        v.bindExecutor(address(this));
        fake.mint(address(v), 100);
        v.queueBurn(7, 100);
        vm.expectRevert(abi.encodeWithSelector(BurnVerifier.BurnNotVerified.selector, 100, 0, 100));
        v.burn(7);
        assertEq(v.queuedByPurchase(7), 100);
    }

    function test_burn_irrecoverableTransfer_isNotSupplyReduction() public {
        MockERC20 plainLock = new MockERC20("plain LOCK (test)", "pLOCK", 18);
        BurnVerifier v = new BurnVerifier(admin, address(plainLock), BurnVerifier.BurnMethod.IrrecoverableTransfer);
        vm.prank(admin);
        v.bindExecutor(address(this));
        plainLock.mint(address(v), 1_000);
        v.queueBurn(3, 1_000);
        uint256 supply = plainLock.totalSupply();
        vm.expectEmit(address(v));
        emit BurnVerifier.LockSentToIrrecoverableAddress(0, 3, 1_000, Economics.DEAD);
        v.burn(3);
        assertEq(plainLock.totalSupply(), supply, "supply unchanged");
        assertEq(plainLock.balanceOf(Economics.DEAD), 1_000);
        assertEq(v.totalIrrecoverable(), 1_000);
        assertEq(v.totalSupplyBurned(), 0);
        BurnVerifier.BurnRecord memory b = v.getBurn(0);
        assertEq(uint8(b.method), uint8(BurnVerifier.BurnMethod.IrrecoverableTransfer));
        assertEq(b.supplyBefore, b.supplyAfter);
    }
}
