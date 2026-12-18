// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {AssetTransfer} from "../../src/economics/lib/AssetTransfer.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {FalseReturnERC20} from "../../src/mocks/FalseReturnERC20.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

contract FeeCollectorTest is EconomicsFixture {
    function test_constructor_revertsZero() public {
        vm.expectRevert(Roles.ZeroAddress.selector);
        new FeeCollector(admin, AssetRegistry(address(0)));
    }

    function test_collect_erc20_recordsReceipt() public {
        usdc.mint(swapAdapter, 1_000);
        vm.startPrank(swapAdapter);
        usdc.approve(address(collector), 1_000);
        bytes32 expectedKey = collector.receiptKey(SWAP, bytes32(uint256(77)));
        vm.expectEmit(address(collector));
        emit FeeCollector.FeeReceived(
            expectedKey, SWAP, bytes32(uint256(77)), address(usdc), 1_000, uint64(block.number), uint64(block.timestamp)
        );
        (bytes32 key, bool created) = collector.collect(SWAP, bytes32(uint256(77)), address(usdc), 1_000);
        vm.stopPrank();
        assertTrue(created);
        assertEq(key, expectedKey);
        FeeCollector.Receipt memory r = collector.getReceipt(key);
        assertEq(r.asset, address(usdc));
        assertEq(r.amount, 1_000);
        assertEq(r.productId, SWAP);
        assertEq(r.receiptId, bytes32(uint256(77)));
        assertEq(r.blockNumber, block.number);
        assertEq(r.timestamp, block.timestamp);
        assertEq(uint8(r.status), uint8(FeeCollector.ReceiptStatus.Received));
        assertEq(r.settlementId, 0);
        FeeCollector.AssetTotals memory t = collector.totals(address(usdc));
        assertEq(t.received, 1_000);
        assertEq(t.pending, 1_000);
        assertEq(usdc.balanceOf(address(collector)), 1_000);
        assertEq(collector.receiptCount(), 1);
    }

    function test_collect_native() public {
        bytes32 key = _collect(swapAdapter, SWAP, NATIVE, 1 ether);
        assertEq(address(collector).balance, 1 ether);
        assertEq(collector.getReceipt(key).amount, 1 ether);
        assertEq(collector.totals(NATIVE).pending, 1 ether);
    }

    function test_collect_idempotentRetryIsNoop() public {
        bytes32 rid = _rid();
        bytes32 key = _collectWithId(swapAdapter, SWAP, rid, address(usdc), 500);
        usdc.mint(swapAdapter, 500);
        vm.startPrank(swapAdapter);
        usdc.approve(address(collector), 500);
        vm.expectEmit(address(collector));
        emit FeeCollector.DuplicateReceiptIgnored(key, SWAP, rid);
        (bytes32 key2, bool created) = collector.collect(SWAP, rid, address(usdc), 500);
        vm.stopPrank();
        assertEq(key2, key);
        assertFalse(created);
        assertEq(usdc.balanceOf(swapAdapter), 500, "nothing pulled on retry");
        assertEq(collector.totals(address(usdc)).received, 500, "no double count");
        assertEq(collector.receiptCount(), 1);
    }

    function test_collect_conflictingRetryReverts() public {
        bytes32 rid = _rid();
        bytes32 key = _collectWithId(swapAdapter, SWAP, rid, address(usdc), 500);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.ReceiptConflict.selector, key));
        vm.prank(swapAdapter);
        collector.collect(SWAP, rid, address(usdc), 501);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.ReceiptConflict.selector, key));
        vm.prank(swapAdapter);
        collector.collect(SWAP, rid, address(weth), 500);
    }

    function test_collect_nativeRetryWithValueReverts() public {
        bytes32 rid = _rid();
        bytes32 key = _collectWithId(swapAdapter, SWAP, rid, NATIVE, 1 ether);
        vm.deal(swapAdapter, 1 ether);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.ReceiptConflict.selector, key));
        vm.prank(swapAdapter);
        collector.collect{value: 1 ether}(SWAP, rid, NATIVE, 1 ether);
        assertEq(swapAdapter.balance, 1 ether, "ETH returned by revert");
        // value-less retry is the idempotent path
        vm.prank(swapAdapter);
        (, bool created) = collector.collect(SWAP, rid, NATIVE, 1 ether);
        assertFalse(created);
    }

    function test_collect_sameReceiptIdDifferentProductIsDistinct() public {
        bytes32 rid = _rid();
        bytes32 a = _collectWithId(swapAdapter, SWAP, rid, address(usdc), 10);
        bytes32 b = _collectWithId(bridgeAdapter, BRIDGE, rid, address(usdc), 10);
        assertTrue(a != b);
        assertEq(collector.totals(address(usdc)).received, 20);
    }

    function test_collect_revertsWhenPaused() public {
        vm.prank(pauser);
        collector.pause();
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        vm.prank(swapAdapter);
        collector.collect(SWAP, bytes32(uint256(1)), address(usdc), 1);
        vm.prank(pauser);
        collector.unpause();
        _collect(swapAdapter, SWAP, address(usdc), 1);
    }

    function test_collect_revertsNotAdapter() public {
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SWAP, bridgeAdapter));
        vm.prank(bridgeAdapter);
        collector.collect(SWAP, bytes32(uint256(1)), address(usdc), 1);
    }

    function test_collect_revertsInactiveProduct() public {
        vm.prank(admin);
        collector.setProductActive(SWAP, false);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SWAP, swapAdapter));
        vm.prank(swapAdapter);
        collector.collect(SWAP, bytes32(uint256(1)), address(usdc), 1);
    }

    function test_collect_revertsZeroAmountAndZeroId() public {
        vm.startPrank(swapAdapter);
        vm.expectRevert(FeeCollector.ZeroAmount.selector);
        collector.collect(SWAP, bytes32(uint256(1)), address(usdc), 0);
        vm.expectRevert(FeeCollector.ZeroReceiptId.selector);
        collector.collect(SWAP, bytes32(0), address(usdc), 1);
        vm.stopPrank();
    }

    function test_collect_revertsUnsupportedAsset() public {
        MockERC20 other = new MockERC20("x", "x", 18);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.UnsupportedAsset.selector, address(other)));
        vm.prank(swapAdapter);
        collector.collect(SWAP, bytes32(uint256(1)), address(other), 1);
    }

    function test_collect_revertsNativeMismatch() public {
        vm.deal(swapAdapter, 2 ether);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NativeAmountMismatch.selector, 2 ether, 1 ether));
        vm.prank(swapAdapter);
        collector.collect{value: 1 ether}(SWAP, bytes32(uint256(1)), NATIVE, 2 ether);
    }

    function test_collect_revertsValueWithErc20() public {
        vm.deal(swapAdapter, 1);
        vm.expectRevert(FeeCollector.UnexpectedNativeValue.selector);
        vm.prank(swapAdapter);
        collector.collect{value: 1}(SWAP, bytes32(uint256(1)), address(usdc), 1);
    }

    function test_collect_rejectsFeeOnTransferAtRuntime() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100); // 1%
        // Even if mis-declared as standard, the runtime measurement rejects it.
        vm.prank(admin);
        registry.listAsset(address(fot), AssetRegistry.TokenClass.StandardERC20, 1);
        fot.mint(swapAdapter, 10_000);
        vm.startPrank(swapAdapter);
        fot.approve(address(collector), 10_000);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.TransferAmountMismatch.selector, 10_000, 9_900));
        collector.collect(SWAP, bytes32(uint256(1)), address(fot), 10_000);
        vm.stopPrank();
    }

    function test_collect_rejectsFalseReturningToken() public {
        FalseReturnERC20 f = new FalseReturnERC20();
        vm.prank(admin);
        registry.listAsset(address(f), AssetRegistry.TokenClass.StandardERC20, 1);
        vm.expectRevert(abi.encodeWithSelector(AssetTransfer.TokenCallFailed.selector, address(f)));
        vm.prank(swapAdapter);
        collector.collect(SWAP, bytes32(uint256(1)), address(f), 1);
    }

    function test_refund_full() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 700);
        vm.expectEmit(address(collector));
        emit FeeCollector.ReceiptRefunded(key, SWAP, address(usdc), 700, alice);
        vm.prank(swapAdapter);
        collector.refund(key, alice);
        assertEq(usdc.balanceOf(alice), 700);
        assertEq(uint8(collector.getReceipt(key).status), uint8(FeeCollector.ReceiptStatus.Refunded));
        FeeCollector.AssetTotals memory t = collector.totals(address(usdc));
        assertEq(t.received, 700);
        assertEq(t.refunded, 700);
        assertEq(t.pending, 0);
        assertEq(t.settled, 0);
    }

    function test_refund_native() public {
        bytes32 key = _collect(swapAdapter, SWAP, NATIVE, 3 ether);
        vm.prank(swapAdapter);
        collector.refund(key, alice);
        assertEq(alice.balance, 3 ether);
    }

    function test_refund_allowedWhilePaused() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 700);
        vm.prank(pauser);
        collector.pause();
        vm.prank(swapAdapter);
        collector.refund(key, alice);
        assertEq(usdc.balanceOf(alice), 700);
    }

    function test_refund_reverts() public {
        bytes32 key = _collect(swapAdapter, SWAP, address(usdc), 700);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SWAP, bridgeAdapter));
        vm.prank(bridgeAdapter);
        collector.refund(key, alice);
        vm.expectRevert(Roles.ZeroAddress.selector);
        vm.prank(swapAdapter);
        collector.refund(key, address(0));
        vm.prank(swapAdapter);
        collector.refund(key, alice);
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, key, FeeCollector.ReceiptStatus.Refunded)
        );
        vm.prank(swapAdapter);
        collector.refund(key, alice);
        bytes32 unknown = keccak256("unknown");
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, unknown, FeeCollector.ReceiptStatus.None)
        );
        vm.prank(swapAdapter);
        collector.refund(unknown, alice);
    }

    function test_refund_afterSettlementReverts() public {
        bytes32 key = _collectAndSettle(address(usdc), 700);
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, key, FeeCollector.ReceiptStatus.Settled)
        );
        vm.prank(swapAdapter);
        collector.refund(key, alice);
    }

    function test_releaseForSettlement_onlyRouter() public {
        vm.expectRevert(FeeCollector.NotRouter.selector);
        collector.releaseForSettlement(address(usdc), new bytes32[](0), block.timestamp, 1);
    }

    function test_bindRouter_onceAndNonZero() public {
        FeeCollector c = new FeeCollector(admin, registry);
        vm.startPrank(admin);
        vm.expectRevert(Roles.ZeroAddress.selector);
        c.bindRouter(address(0));
        c.bindRouter(address(router));
        vm.expectRevert(FeeCollector.RouterAlreadyBound.selector);
        c.bindRouter(address(router));
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        vm.prank(stranger);
        c.bindRouter(address(router));
    }

    function test_registerProduct_andStatus() public {
        bytes32 p = keccak256("omega.product.pool");
        vm.startPrank(admin);
        vm.expectRevert(Roles.ZeroAddress.selector);
        collector.registerProduct(p, address(0), bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.UnknownProduct.selector, p));
        collector.setProductActive(p, false);
        collector.registerProduct(p, alice, keccak256("m"));
        collector.setProductActive(p, false);
        vm.stopPrank();
        FeeCollector.Product memory prod = collector.getProduct(p);
        assertEq(prod.adapter, alice);
        assertFalse(prod.active);
        assertEq(prod.metadataHash, keccak256("m"));
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, collector.PRODUCT_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        collector.registerProduct(p, alice, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, collector.PRODUCT_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        collector.setProductActive(p, true);
    }

    function test_pause_onlyPauser() public {
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, collector.PAUSER_ROLE(), stranger));
        vm.prank(stranger);
        collector.pause();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, collector.PAUSER_ROLE(), stranger));
        vm.prank(stranger);
        collector.unpause();
    }

    function test_receive_rejectsPlainEth() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(collector).call{value: 1 ether}("");
        assertFalse(ok);
    }
}
