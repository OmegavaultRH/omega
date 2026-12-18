// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {AllocationSink} from "../../src/economics/lib/AllocationSink.sol";
import {IAllocationSink} from "../../src/economics/interfaces/IAllocationSink.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";

contract RevenueRouterTest is EconomicsFixture {
    function test_constructor_revertsZero() public {
        vm.expectRevert(RevenueRouter.ZeroAddress.selector);
        new RevenueRouter(collector, IAllocationSink(address(0)), IAllocationSink(address(distributor)), IAllocationSink(address(team)), 0);
        vm.expectRevert(RevenueRouter.ZeroAddress.selector);
        new RevenueRouter(FeeCollector(payable(address(0))), IAllocationSink(address(reserve)), IAllocationSink(address(distributor)), IAllocationSink(address(team)), 0);
    }

    function test_constants() public view {
        assertEq(router.BUYBACK_BPS(), 4000);
        assertEq(router.REWARDS_BPS(), 5000);
        assertEq(router.TEAM_BPS(), 1000);
        assertEq(router.BPS_DENOMINATOR(), 10_000);
        assertEq(router.SETTLEMENT_DELAY(), SETTLEMENT_DELAY);
    }

    function test_settle_splits40_50_10() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 1_000_000);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectEmit(address(router));
        emit RevenueRouter.SettlementExecuted(1, address(usdc), 1, 1_000_000, 400_000, 500_000, 100_000, 0);
        vm.prank(stranger); // permissionless
        uint256 id = router.settle(address(usdc), _one(key));
        assertEq(id, 1);
        assertEq(reserve.reserved(address(usdc)), 400_000);
        assertEq(distributor.accounted(address(usdc)), 500_000);
        assertEq(team.accounted(address(usdc)), 100_000);
        assertEq(usdc.balanceOf(address(reserve)), 400_000);
        assertEq(usdc.balanceOf(address(distributor)), 500_000);
        assertEq(usdc.balanceOf(address(team)), 100_000);
        assertEq(usdc.balanceOf(address(collector)), 0);
        assertEq(distributor.funding(distributor.currentEpoch(), address(usdc)), 500_000);
        FeeCollector.Receipt memory r = collector.getReceipt(key);
        assertEq(uint8(r.status), uint8(FeeCollector.ReceiptStatus.Settled));
        assertEq(r.settlementId, 1);
        FeeCollector.AssetTotals memory t = collector.totals(address(usdc));
        assertEq(t.settled, 1_000_000);
        assertEq(t.pending, 0);
        RevenueRouter.Ledger memory l = router.ledger(address(usdc));
        assertEq(l.cumulativeSettled, 1_000_000);
        assertEq(router.dust(address(usdc)), 0);
    }

    function test_settle_dustCarriedDeterministically() public {
        // 7 → floor: 2 / 3 / 0, dust 2 held by router
        bytes32 k1 = _collect(swapAdapter, SWAP, address(usdc), 7);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(k1));
        assertEq(reserve.reserved(address(usdc)), 2);
        assertEq(distributor.accounted(address(usdc)), 3);
        assertEq(team.accounted(address(usdc)), 0);
        assertEq(router.dust(address(usdc)), 2);
        assertEq(usdc.balanceOf(address(router)), 2);
        // +3 → cumulative 10: 4 / 5 / 1, increments 2 / 2 / 1, dust 0
        bytes32 k2 = _collect(swapAdapter, SWAP, address(usdc), 3);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectEmit(address(router));
        emit RevenueRouter.SettlementExecuted(2, address(usdc), 1, 3, 2, 2, 1, 0);
        router.settle(address(usdc), _one(k2));
        assertEq(reserve.reserved(address(usdc)), 4);
        assertEq(distributor.accounted(address(usdc)), 5);
        assertEq(team.accounted(address(usdc)), 1);
        assertEq(router.dust(address(usdc)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function test_settle_perAssetLedgersIndependent() public {
        _collectAndSettle(address(usdc), 9);
        _collectAndSettle(address(weth), 1e18);
        assertEq(router.dust(address(usdc)), 2); // 9 -> 3 / 4 / 0
        assertEq(router.dust(address(weth)), 0);
        assertEq(reserve.reserved(address(weth)), 0.4e18);
        assertEq(reserve.reserved(address(usdc)), 3);
    }

    function test_settle_native() public {
        _collectAndSettle(NATIVE, 1 ether);
        assertEq(address(reserve).balance, 0.4 ether);
        assertEq(address(distributor).balance, 0.5 ether);
        assertEq(address(team).balance, 0.1 ether);
    }

    function test_settle_batchMultipleProducts() public {
        bytes32[] memory keys = new bytes32[](3);
        keys[0] = _collect(swapAdapter, SWAP, address(usdc), 100);
        keys[1] = _collect(bridgeAdapter, BRIDGE, address(usdc), 200);
        keys[2] = _collect(swapAdapter, SWAP, address(usdc), 300);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), keys);
        assertEq(collector.totals(address(usdc)).settled, 600);
        assertEq(reserve.reserved(address(usdc)), 240);
    }

    function test_settle_revertsEmptyAndTooLarge() public {
        vm.expectRevert(RevenueRouter.EmptyBatch.selector);
        router.settle(address(usdc), new bytes32[](0));
        vm.expectRevert(abi.encodeWithSelector(RevenueRouter.BatchTooLarge.selector, 257));
        router.settle(address(usdc), new bytes32[](257));
    }

    function test_settle_revertsBeforeRefundWindow() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 100);
        uint256 receivedAt = block.timestamp;
        vm.warp(block.timestamp + SETTLEMENT_DELAY - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                FeeCollector.SettlementTooEarly.selector, key, uint64(receivedAt), block.timestamp - SETTLEMENT_DELAY
            )
        );
        router.settle(address(usdc), _one(key));
    }

    function test_settle_revertsDoubleSettleAndDuplicateKey() public {
        bytes32 key = _collectAndSettle(address(usdc), 100);
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, key, FeeCollector.ReceiptStatus.Settled)
        );
        router.settle(address(usdc), _one(key));

        bytes32 k2 = _collect(swapAdapter, SWAP, address(usdc), 100);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        bytes32[] memory dup = new bytes32[](2);
        dup[0] = k2;
        dup[1] = k2;
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, k2, FeeCollector.ReceiptStatus.Settled)
        );
        router.settle(address(usdc), dup);
    }

    function test_settle_revertsRefundedReceipt() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 100);
        vm.prank(swapAdapter);
        collector.refund(key, alice);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, key, FeeCollector.ReceiptStatus.Refunded)
        );
        router.settle(address(usdc), _one(key));
    }

    function test_settle_revertsAssetMismatch() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 100);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.AssetMismatch.selector, key, address(weth), address(usdc)));
        router.settle(address(weth), _one(key));
    }

    function test_settle_notBlockedByPause() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 100);
        vm.prank(pauser);
        collector.pause();
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(key));
        assertEq(collector.totals(address(usdc)).settled, 100);
    }

    function test_receive_onlyCollector() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(router).call{value: 1}("");
        assertFalse(ok);
    }

    // ---------------------------------------------------------------- sinks

    function test_sink_onlyRouter() public {
        vm.expectRevert(AllocationSink.NotRouter.selector);
        reserve.onAllocation(address(usdc), 1);
        vm.expectRevert(AllocationSink.NotRouter.selector);
        distributor.onAllocation(address(usdc), 1);
        vm.expectRevert(AllocationSink.NotRouter.selector);
        team.onAllocation(address(usdc), 1);
    }

    function test_sink_rejectsUnbackedCredit() public {
        vm.expectRevert(abi.encodeWithSelector(AllocationSink.AllocationNotBacked.selector, address(usdc), 0, 5));
        vm.prank(address(router));
        reserve.onAllocation(address(usdc), 5);
    }

    function test_sink_nativeValueMismatch() public {
        vm.deal(address(router), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(AllocationSink.NativeValueMismatch.selector, 2, 1));
        vm.prank(address(router));
        team.onAllocation{value: 1}(NATIVE, 2);
        vm.expectRevert(abi.encodeWithSelector(AllocationSink.NativeValueMismatch.selector, 0, 1));
        vm.prank(address(router));
        team.onAllocation{value: 1}(address(usdc), 0);
    }

    function test_sink_bindRouterOnce() public {
        vm.startPrank(admin);
        vm.expectRevert(AllocationSink.RouterAlreadyBound.selector);
        reserve.bindRouter(address(1));
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        vm.prank(stranger);
        team.bindRouter(address(1));
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_splitOf_sumsExactly(uint256 amount) public view {
        amount = bound(amount, 0, type(uint240).max);
        (uint256 b, uint256 r, uint256 t, uint256 d) = router.splitOf(amount);
        assertEq(b + r + t + d, amount);
        assertEq(b, amount * 4000 / 10_000);
        assertEq(r, amount * 5000 / 10_000);
        assertEq(t, amount * 1000 / 10_000);
        assertLe(d, 2);
    }

    function testFuzz_sequentialSettlements_conserve(uint96[8] memory amounts) public {
        uint256 cum;
        for (uint256 i = 0; i < amounts.length; ++i) {
            uint256 a = bound(amounts[i], 1, type(uint96).max);
            _collectAndSettle(address(weth), a);
            cum += a;
            uint256 b = reserve.reserved(address(weth));
            uint256 r = distributor.accounted(address(weth));
            uint256 t = team.accounted(address(weth));
            uint256 d = router.dust(address(weth));
            assertEq(b + r + t + d, cum, "buckets + dust == settled");
            assertEq(b, cum * 4000 / 10_000);
            assertEq(r, cum * 5000 / 10_000);
            assertEq(t, cum * 1000 / 10_000);
            assertLe(d, 2);
            assertEq(weth.balanceOf(address(router)), d, "dust is real, held by router");
        }
    }

    function testFuzz_batchSettlement_matchesSingle(uint64 a, uint64 b, uint64 c) public {
        bytes32[] memory keys = new bytes32[](3);
        keys[0] = _collect(swapAdapter, SWAP, address(usdc), uint256(a) + 1);
        keys[1] = _collect(swapAdapter, SWAP, address(usdc), uint256(b) + 1);
        keys[2] = _collect(swapAdapter, SWAP, address(usdc), uint256(c) + 1);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), keys);
        uint256 total = uint256(a) + b + c + 3;
        (uint256 eb, uint256 er, uint256 et, uint256 ed) = router.splitOf(total);
        assertEq(reserve.reserved(address(usdc)), eb);
        assertEq(distributor.accounted(address(usdc)), er);
        assertEq(team.accounted(address(usdc)), et);
        assertEq(router.dust(address(usdc)), ed);
    }
}
