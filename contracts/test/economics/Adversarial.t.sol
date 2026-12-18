// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {RewardDistributor} from "../../src/economics/RewardDistributor.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {ReentrancyGuard} from "../../src/economics/lib/ReentrancyGuard.sol";
import {ReentrantERC20} from "../../src/mocks/ReentrantERC20.sol";
import {RebasingERC20} from "../../src/mocks/RebasingERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {MockMarketAdapter} from "../../src/mocks/MockMarketAdapter.sol";

/// Adversarial and edge-case scenarios across the whole economics pipeline.
contract AdversarialTest is EconomicsFixture {
    ReentrantERC20 internal rt;

    function setUp() public override {
        super.setUp();
        rt = new ReentrantERC20();
        vm.prank(admin);
        registry.listAsset(address(rt), AssetRegistry.TokenClass.StandardERC20, 7);
    }

    function _reentryBlocked() internal view {
        assertEq(rt.reentryAttempts(), 1);
        assertFalse(rt.lastCallSucceeded());
        assertEq(bytes4(rt.lastReturnData()), ReentrancyGuard.Reentrancy.selector);
    }

    // ---------------------------------------------------------------- reentrancy

    function test_reentrancy_collect() public {
        rt.mint(swapAdapter, 200);
        vm.prank(swapAdapter);
        rt.approve(address(collector), 200);
        rt.arm(address(collector), abi.encodeCall(FeeCollector.collect, (SWAP, bytes32(uint256(999)), address(rt), 100)));
        vm.prank(swapAdapter);
        collector.collect(SWAP, bytes32(uint256(1)), address(rt), 100);
        _reentryBlocked();
        assertEq(collector.receiptCount(), 1);
        assertEq(collector.totals(address(rt)).received, 100);
    }

    function test_reentrancy_settle() public {
        bytes32 k1 = _collect(swapAdapter, SWAP, address(rt), 1_000);
        bytes32 k2 = _collect(swapAdapter, SWAP, address(rt), 1_000);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        rt.arm(address(router), abi.encodeCall(RevenueRouter.settle, (address(rt), _one(k2))));
        router.settle(address(rt), _one(k1));
        _reentryBlocked();
        assertEq(uint8(collector.getReceipt(k2).status), uint8(FeeCollector.ReceiptStatus.Received));
        assertEq(collector.totals(address(rt)).settled, 1_000);
    }

    function test_reentrancy_refund() public {
        bytes32 k1 = _collect(swapAdapter, SWAP, address(rt), 1_000);
        bytes32 k2 = _collect(swapAdapter, SWAP, address(rt), 1_000);
        rt.arm(address(collector), abi.encodeCall(FeeCollector.refund, (k2, address(rt))));
        vm.prank(swapAdapter);
        collector.refund(k1, alice);
        _reentryBlocked();
        assertEq(uint8(collector.getReceipt(k2).status), uint8(FeeCollector.ReceiptStatus.Received));
    }

    function test_reentrancy_claim() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(rt), 2_000); // 1_000 rewards
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(rt), _amts(600, 400));
        _publishAndActivate(e, _root(leaves), 10);
        rt.arm(
            address(distributor),
            abi.encodeCall(RewardDistributor.claim, (e, bob, address(rt), 400, _proof(leaves, 1)))
        );
        distributor.claim(e, alice, address(rt), 600, _proof(leaves, 0));
        _reentryBlocked();
        assertFalse(distributor.hasClaimed(e, bob, address(rt)));
        distributor.claim(e, bob, address(rt), 400, _proof(leaves, 1));
        assertEq(rt.balanceOf(bob), 400);
    }

    // ---------------------------------------------------------------- token policy

    function test_feeOnTransfer_rejected_evenIfMisdeclared() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(1); // 0.01%
        vm.prank(admin);
        registry.listAsset(address(fot), AssetRegistry.TokenClass.StandardERC20, 1);
        fot.mint(swapAdapter, 1e18);
        vm.startPrank(swapAdapter);
        fot.approve(address(collector), 1e18);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.TransferAmountMismatch.selector, 1e18, 1e18 - 1e14));
        collector.collect(SWAP, bytes32(uint256(1)), address(fot), 1e18);
        vm.stopPrank();
    }

    function test_rebasing_negativeRebaseHaltsSettlement() public {
        RebasingERC20 reb = new RebasingERC20();
        vm.prank(admin);
        registry.listAsset(address(reb), AssetRegistry.TokenClass.StandardERC20, 1); // admin misdeclaration
        reb.mint(swapAdapter, 1_000e18);
        vm.startPrank(swapAdapter);
        reb.approve(address(collector), 1_000e18);
        (bytes32 key,) = collector.collect(SWAP, bytes32(uint256(1)), address(reb), 1_000e18);
        vm.stopPrank();
        reb.rebase(9, 10); // -10%
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.BackingShortfall.selector, address(reb), 900e18, 1_000e18));
        router.settle(address(reb), _one(key));
        // The receipt stays Received: the asset is frozen pending manual investigation (documented).
        assertEq(uint8(collector.getReceipt(key).status), uint8(FeeCollector.ReceiptStatus.Received));
    }

    function test_rebasing_positiveRebase_settlementRefusesMismatch() public {
        RebasingERC20 reb = new RebasingERC20();
        vm.prank(admin);
        registry.listAsset(address(reb), AssetRegistry.TokenClass.StandardERC20, 1);
        reb.mint(swapAdapter, 1_000e18);
        vm.startPrank(swapAdapter);
        reb.approve(address(collector), 1_000e18);
        (bytes32 key,) = collector.collect(SWAP, bytes32(uint256(1)), address(reb), 1_000e18);
        vm.stopPrank();
        reb.rebase(11, 10); // +10%
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        // Share-based accounting rounds the transfer down by 1 wei; the router measures what it
        // actually received and refuses to allocate a mismatched amount. Rebasing tokens therefore
        // cannot settle at all, which is the documented, conservative outcome.
        vm.expectRevert(abi.encodeWithSelector(RevenueRouter.ReleaseMismatch.selector, 1_000e18, 1_000e18 - 1));
        router.settle(address(reb), _one(key));
        assertEq(collector.totals(address(reb)).settled, 0, "surplus never counted as earnings");
        assertApproxEqAbs(reb.balanceOf(address(collector)), 1_100e18, 1);
    }

    // ---------------------------------------------------------------- market

    function test_maliciousAdapter_belowMinOut_fundsSafe() public {
        _collectAndSettle(address(usdc), 1_000_000);
        MockMarketAdapter evil = new MockMarketAdapter(2e18);
        evil.setMode(MockMarketAdapter.Mode.LyingQuote);
        _approveMarket(address(evil), address(usdc), address(usdcPool));
        BuybackExecutor.Quote memory q = _quote(address(usdc), 400_000);
        q.adapter = address(evil);
        vm.prank(keeper);
        (bool ok,) = executor.executeBuyback(q);
        assertFalse(ok);
        assertEq(reserve.reserved(address(usdc)), 400_000);
        assertEq(usdc.balanceOf(address(evil)), 0);
    }

    function test_expiredQuote_reverts() public {
        _collectAndSettle(address(usdc), 1_000_000);
        BuybackExecutor.Quote memory q = _quote(address(usdc), 1_000);
        vm.warp(block.timestamp + 6 minutes);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.QuoteExpired.selector, q.expiry, block.timestamp));
        vm.prank(keeper);
        executor.executeBuyback(q);
    }

    // ---------------------------------------------------------------- merkle replay

    function test_replayedProof_acrossEpochs() public {
        uint256 e0 = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        bytes32[] memory l0 = _leaves(e0, _pair(alice, bob), address(usdc), _amts(250_000, 250_000));
        bytes32 root0 = _root(l0);
        _publishAndActivate(e0, root0, 2);
        distributor.claim(e0, alice, address(usdc), 250_000, _proof(l0, 0));
        // Fund e1 and (maliciously or by mistake) publish the SAME root for e1.
        uint256 e1 = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        _publishAndActivate(e1, root0, 2);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e1, alice, address(usdc), 250_000, _proof(l0, 0));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.AlreadyClaimed.selector, e0, alice, address(usdc)));
        distributor.claim(e0, alice, address(usdc), 250_000, _proof(l0, 0));
    }

    function test_wrongChainIdLeaf_rejected() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        bytes32 foreign = keccak256(
            bytes.concat(keccak256(abi.encode(uint256(4663), address(distributor), e, alice, address(usdc), uint256(500_000))))
        );
        bytes32 otherDeployment = keccak256(
            bytes.concat(keccak256(abi.encode(block.chainid, address(0xD15), e, alice, address(usdc), uint256(500_000))))
        );
        bytes32[] memory leaves = new bytes32[](2);
        leaves[0] = foreign;
        leaves[1] = otherDeployment;
        _publishAndActivate(e, _root(leaves), 1);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(usdc), 500_000, _proof(leaves, 0));
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(usdc), 500_000, _proof(leaves, 1));
    }

    function test_wrongChainAtClaimTime() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(usdc), _amts(1, 1));
        _publishAndActivate(e, _root(leaves), 1);
        vm.chainId(4663);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(usdc), 1, _proof(leaves, 0));
    }

    function test_internalNodeCannotBeClaimedAsLeaf() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(usdc), _amts(1, 1));
        bytes32 root = _root(leaves);
        _publishAndActivate(e, root, 1);
        // An attacker cannot present the root/internal node as a leaf: leaves are double-hashed over
        // a 192-byte preimage, so no (account, asset, amount) maps to the node.
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(usdc), uint256(root), new bytes32[](0));
    }

    // ---------------------------------------------------------------- epochs and timing

    function test_zeroEligibleSupply_fundsRetained() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(NATIVE, 2 ether);
        _publishAndActivate(e, bytes32(0), 0);
        distributor.retainZeroEligible(e, NATIVE);
        assertEq(distributor.retained(NATIVE), 1 ether);
        assertEq(address(distributor).balance, 1 ether);
        assertEq(team.accounted(NATIVE), 0.2 ether, "team got exactly its 10%, nothing more");
    }

    function test_lateFees_afterEpochClose_fundNextEpoch() public {
        uint256 e0 = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000); // e0: 500_000
        vm.warp(distributor.epochEnd(e0) - 10 minutes);
        bytes32 late = _collect(swapAdapter, SWAP, address(usdc), 2_000_000); // received in e0
        vm.warp(distributor.epochEnd(e0)); // e0 closes
        bytes32[] memory leaves = _leaves(e0, _pair(alice, bob), address(usdc), _amts(250_000, 250_000));
        vm.prank(publisher);
        distributor.proposeRoot(e0, _root(leaves), 2, bytes32(0));
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(late)); // settled in e0+1
        assertEq(distributor.funding(e0, address(usdc)), 500_000, "closed epoch unchanged");
        assertEq(distributor.funding(e0 + 1, address(usdc)), 1_000_000);
        vm.warp(block.timestamp + CHALLENGE_WINDOW);
        distributor.claim(e0, alice, address(usdc), 250_000, _proof(leaves, 0));
        distributor.claim(e0, bob, address(usdc), 250_000, _proof(leaves, 1));
        assertEq(distributor.available(e0, address(usdc)), 0);
    }

    function test_delayedSettlement_anyoneLater() public {
        bytes32 key = _collect(bridgeAdapter, BRIDGE, address(weth), 3e18);
        vm.warp(block.timestamp + 45 days); // nobody settled for weeks
        vm.prank(stranger);
        router.settle(address(weth), _one(key));
        assertEq(distributor.funding(distributor.currentEpoch(), address(weth)), 1.5e18);
        assertEq(collector.totals(address(weth)).pending, 0);
    }

    function test_pauseOnlyBlocksIntake() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        bytes32 pending = _collect(swapAdapter, SWAP, address(usdc), 10);
        bytes32 toRefund = _collect(swapAdapter, SWAP, address(usdc), 20);
        vm.prank(pauser);
        collector.pause();
        // intake blocked
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        vm.prank(swapAdapter);
        collector.collect(SWAP, bytes32(uint256(424242)), address(usdc), 1);
        // everything else works
        vm.prank(swapAdapter);
        collector.refund(toRefund, alice);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(pending));
        BuybackExecutor.Quote memory q = _quote(address(usdc), 1_000);
        vm.prank(keeper);
        (bool ok,) = executor.executeBuyback(q);
        assertTrue(ok);
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(usdc), _amts(1, 1));
        _publishAndActivate(e, _root(leaves), 1);
        distributor.claim(e, alice, address(usdc), 1, _proof(leaves, 0));
        vm.prank(admin);
        team.proposeDestination(teamWallet, bytes32(0));
        vm.warp(block.timestamp + TEAM_TIMELOCK);
        team.activateDestination();
        vm.prank(teamOperator);
        team.withdraw(address(usdc), 1);
    }

    function test_midEpochFundingMultipleSettlements_singleRoot() public {
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 333);
        vm.warp(block.timestamp + 2 days);
        _collectAndSettle(address(usdc), 667);
        // 1000 total → rewards cumulative floor = 500 (166 + 334 increments)
        assertEq(distributor.funding(e, address(usdc)), 500);
        address[] memory accts = new address[](3);
        accts[0] = alice;
        accts[1] = bob;
        accts[2] = carol;
        uint256[] memory amts = new uint256[](3);
        // time-weighted shares computed offchain: 3:2:1 of 500 → 250, 166, 83 (1 unit rounding remainder stays)
        amts[0] = 250;
        amts[1] = 166;
        amts[2] = 83;
        bytes32[] memory leaves = new bytes32[](3);
        for (uint256 i = 0; i < 3; ++i) leaves[i] = distributor.leafHash(e, accts[i], address(usdc), amts[i]);
        _publishAndActivate(e, _root(leaves), 6);
        for (uint256 i = 0; i < 3; ++i) distributor.claim(e, accts[i], address(usdc), amts[i], _proof(leaves, i));
        assertEq(distributor.available(e, address(usdc)), 1, "rounding remainder stays in the epoch");
    }
}
