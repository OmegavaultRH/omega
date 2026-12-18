// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../utils/EconomicsFixture.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {AllocationSink} from "../../../src/economics/lib/AllocationSink.sol";
import {AssetTransfer} from "../../../src/economics/lib/AssetTransfer.sol";
import {ReentrancyGuard} from "../../../src/economics/lib/ReentrancyGuard.sol";
import {Roles} from "../../../src/economics/lib/Roles.sol";
import {EvilToken, HookToken, IHookReceiver} from "./RedTeamMocks.sol";

/// Red team — intake (FeeCollector) and split (RevenueRouter).
/// Each test FAILS if the hypothesised bug exists.
contract RT_IntakeTest is EconomicsFixture, IHookReceiver {
    using AssetTransfer for address;

    address internal attacker = makeAddr("attacker");
    EvilToken internal evil;
    HookToken internal hook;
    bytes internal hookCall;
    address internal hookTarget;
    bool internal hookOk;
    bytes internal hookRet;

    function setUp() public override {
        super.setUp();
        evil = new EvilToken();
        hook = new HookToken();
        vm.startPrank(admin);
        registry.listAsset(address(evil), AssetRegistry.TokenClass.StandardERC20, 7);
        registry.listAsset(address(hook), AssetRegistry.TokenClass.StandardERC20, 7);
        vm.stopPrank();
    }

    function onTokenHook(address, address, uint256) external {
        if (hookTarget == address(0)) return;
        address t = hookTarget;
        hookTarget = address(0);
        (hookOk, hookRet) = t.call(hookCall);
    }

    // ------------------------------------------------------------------ RT-01 (confirmed, fixed)

    /// A product manager re-points a product to an attacker-controlled "adapter" and refunds every
    /// pending receipt the PREVIOUS adapter deposited, diverting revenue before the split.
    function test_RT01_repointedAdapterCannotRefundOldReceipts() public {
        bytes32 k1 = _collect(swapAdapter, SWAP, address(usdc), 1_000_000);
        bytes32 k2 = _collect(swapAdapter, SWAP, NATIVE, 1 ether);

        vm.prank(admin); // PRODUCT_MANAGER_ROLE
        collector.registerProduct(SWAP, attacker, keccak256("re-pointed"));

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SWAP, attacker));
        collector.refund(k1, attacker);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SWAP, attacker));
        collector.refund(k2, attacker);

        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(attacker.balance, 0);
        // The old receipts still settle into the 40/50/10 split.
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(k1));
        assertEq(distributor.totalCredited(address(usdc)), 500_000);
    }

    /// After a re-point the OLD adapter also loses refund rights (both checks must pass).
    function test_RT01_oldAdapterLosesRefundAfterRepoint() public {
        bytes32 k = _collect(swapAdapter, SWAP, address(usdc), 1_000);
        vm.prank(admin);
        collector.registerProduct(SWAP, bridgeAdapter, keccak256("re-pointed"));
        vm.prank(swapAdapter);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SWAP, swapAdapter));
        collector.refund(k, swapAdapter);
        // Pointing back restores it (same adapter that deposited).
        vm.prank(admin);
        collector.registerProduct(SWAP, swapAdapter, keccak256("restored"));
        vm.prank(swapAdapter);
        collector.refund(k, swapAdapter);
        assertEq(usdc.balanceOf(swapAdapter), 1_000);
    }

    // ------------------------------------------------------------------ RT-02 (confirmed, fixed)

    /// Late-binding window: if fees can be collected before the router is bound, the admin can later
    /// bind an arbitrary "router" (an EOA) and pull every pending receipt to itself.
    function test_RT02_noIntakeBeforeRouterBound() public {
        FeeCollector c = new FeeCollector(admin, registry);
        vm.startPrank(admin);
        c.grantRole(c.PRODUCT_MANAGER_ROLE(), admin);
        c.registerProduct(SWAP, swapAdapter, bytes32(0));
        vm.stopPrank();
        usdc.mint(swapAdapter, 1_000);
        vm.startPrank(swapAdapter);
        usdc.approve(address(c), 1_000);
        vm.expectRevert(bytes4(keccak256("RouterNotBound()")));
        c.collect(SWAP, bytes32(uint256(1)), address(usdc), 1_000);
        vm.stopPrank();

        // Without intake, binding an attacker "router" has nothing to take.
        vm.prank(admin);
        c.bindRouter(attacker);
        vm.prank(attacker);
        uint256 got = c.releaseForSettlement(address(usdc), new bytes32[](0), block.timestamp, 1);
        assertEq(got, 0);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    // ------------------------------------------------------------------ refuted hypotheses

    /// RT-10: a duplicated key inside one batch must not be settled twice.
    function test_RT10_duplicateKeyInBatchReverts() public {
        bytes32 k = _collect(swapAdapter, SWAP, address(usdc), 1_000);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        bytes32[] memory b = new bytes32[](2);
        b[0] = k;
        b[1] = k;
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, k, FeeCollector.ReceiptStatus.Settled)
        );
        router.settle(address(usdc), b);
    }

    /// RT-11: dust exploitation across many 1-unit receipts. Cumulative floor keeps every bucket at
    /// exactly floor(C·bps/10000) and dust in [0,2], no matter how receipts are batched.
    function testFuzz_RT11_tinyReceiptsBatchingIndependent(uint8 n, uint256 seed) public {
        n = uint8(bound(n, 1, 120));
        bytes32[] memory ks = new bytes32[](n);
        uint256 total;
        for (uint256 i = 0; i < n; ++i) {
            uint256 amt = 1 + (uint256(keccak256(abi.encode(seed, i))) % 3); // 1..3 base units
            ks[i] = _collect(swapAdapter, SWAP, address(usdc), amt);
            total += amt;
        }
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        uint256 i0;
        while (i0 < n) {
            uint256 sz = 1 + (uint256(keccak256(abi.encode(seed, "b", i0))) % 7);
            if (i0 + sz > n) sz = n - i0;
            bytes32[] memory b = new bytes32[](sz);
            for (uint256 j = 0; j < sz; ++j) b[j] = ks[i0 + j];
            router.settle(address(usdc), b);
            i0 += sz;
            uint256 c = router.ledger(address(usdc)).cumulativeSettled;
            assertEq(reserve.totalCredited(address(usdc)), c * 4000 / 10_000);
            assertEq(distributor.totalCredited(address(usdc)), c * 5000 / 10_000);
            assertEq(team.totalCredited(address(usdc)), c * 1000 / 10_000);
            assertLe(router.dust(address(usdc)), 2);
            assertEq(usdc.balanceOf(address(router)), router.dust(address(usdc)));
        }
        assertEq(router.ledger(address(usdc)).cumulativeSettled, total);
    }

    /// RT-12: donations to every contract never change accounted liabilities or the split.
    function test_RT12_donationsDoNotInflateAccounting() public {
        bytes32 k = _collect(swapAdapter, SWAP, address(usdc), 1_001);
        usdc.mint(address(collector), 777);
        usdc.mint(address(router), 555);
        usdc.mint(address(reserve), 333);
        usdc.mint(address(distributor), 222);
        usdc.mint(address(team), 111);
        // Force-fed ETH (SELFDESTRUCT / coinbase) is modelled with vm.deal.
        vm.deal(address(router), 1 ether);
        vm.deal(address(collector), 1 ether);

        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(k));
        assertEq(reserve.accounted(address(usdc)), 400);
        assertEq(distributor.accounted(address(usdc)), 500);
        assertEq(team.accounted(address(usdc)), 100);
        assertEq(router.dust(address(usdc)), 1);
        assertEq(collector.totals(address(usdc)).pending, 0);
        // Team can only withdraw what was credited, never the donation.
        vm.prank(admin);
        team.proposeDestination(teamWallet, bytes32(0));
        vm.warp(block.timestamp + TEAM_TIMELOCK);
        team.activateDestination();
        vm.prank(teamOperator);
        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("ExceedsBucket(uint256,uint256)")), 101, 100));
        team.withdraw(address(usdc), 101);
    }

    /// RT-13: a listed token that later turns on a transfer fee halts settlement of that asset
    /// (ReleaseMismatch) instead of mis-allocating; pending funds stay and remain refundable.
    function test_RT13_feeSwitchedOnAfterListing_haltsNotLeaks() public {
        bytes32 k = _collect(swapAdapter, SWAP, address(evil), 10_000);
        evil.setFeeBps(100);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectRevert(abi.encodeWithSelector(RevenueRouter.ReleaseMismatch.selector, 10_000, 9_900));
        router.settle(address(evil), _one(k));
        assertEq(collector.totals(address(evil)).pending, 10_000);
        // New intake is rejected at runtime, too.
        evil.mint(swapAdapter, 1_000);
        vm.startPrank(swapAdapter);
        evil.approve(address(collector), 1_000);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.TransferAmountMismatch.selector, 1_000, 990));
        collector.collect(SWAP, bytes32(uint256(9_999)), address(evil), 1_000);
        vm.stopPrank();
    }

    /// RT-14: paused token — settlement reverts atomically and succeeds after unpause.
    function test_RT14_pausedTokenIsAtomicAndRecovers() public {
        bytes32 k = _collect(swapAdapter, SWAP, address(evil), 1_000);
        evil.setPaused(true);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectRevert();
        router.settle(address(evil), _one(k));
        assertEq(uint8(collector.getReceipt(k).status), uint8(FeeCollector.ReceiptStatus.Received));
        evil.setPaused(false);
        router.settle(address(evil), _one(k));
        assertEq(distributor.accounted(address(evil)), 500);
    }

    /// RT-15: token that starts returning false (no revert) cannot fake a deposit or a settlement.
    function test_RT15_falseReturningAfterListing() public {
        bytes32 k = _collect(swapAdapter, SWAP, address(evil), 1_000);
        evil.setReturnFalse(true);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        vm.expectRevert(abi.encodeWithSelector(AssetTransfer.TokenCallFailed.selector, address(evil)));
        router.settle(address(evil), _one(k));
        evil.mint(swapAdapter, 5);
        vm.prank(swapAdapter);
        vm.expectRevert(abi.encodeWithSelector(AssetTransfer.TokenCallFailed.selector, address(evil)));
        collector.collect(SWAP, bytes32(uint256(424242)), address(evil), 5);
    }

    /// RT-16: ERC-777-style hook during settlement re-enters the router, the collector (refund of
    /// another pending receipt) and a bucket's onAllocation. Every state-changing re-entry fails.
    function test_RT16_hookReentryDuringSettle() public {
        bytes32 k1 = _collect(swapAdapter, SWAP, address(hook), 1_000);
        bytes32 k2 = _collect(swapAdapter, SWAP, address(hook), 1_000);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        hook.setHook(address(this));

        // (a) router.settle re-entered from the collector→router transfer.
        hookTarget = address(router);
        hookCall = abi.encodeCall(RevenueRouter.settle, (address(hook), _one(k2)));
        router.settle(address(hook), _one(k1));
        assertFalse(hookOk);
        assertEq(bytes4(hookRet), ReentrancyGuard.Reentrancy.selector);

        // (b) direct onAllocation by a non-router is rejected even mid-settlement.
        hookTarget = address(distributor);
        hookCall = abi.encodeCall(AllocationSink.onAllocation, (address(hook), 1));
        router.settle(address(hook), _one(k2));
        assertFalse(hookOk);
        assertEq(bytes4(hookRet), AllocationSink.NotRouter.selector);

        assertEq(collector.totals(address(hook)).settled, 2_000);
        assertEq(distributor.accounted(address(hook)), 1_000);
    }

    /// RT-17: stranger cannot bind, re-bind, grant, or revoke anything; renounce only affects self.
    function test_RT17_roleGriefing() public {
        bytes32 pub = distributor.ROOT_PUBLISHER_ROLE();
        bytes32 pauserRole = collector.PAUSER_ROLE();
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        distributor.revokeRole(pub, publisher);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        collector.grantRole(pauserRole, stranger);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        reserve.bindExecutor(stranger);
        distributor.renounceRole(pub); // no-op for a non-member
        vm.stopPrank();
        assertTrue(distributor.hasRole(pub, publisher));
        // Pauser cannot block settlement or refunds.
        bytes32 k = _collect(swapAdapter, SWAP, address(usdc), 100);
        vm.prank(pauser);
        collector.pause();
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(usdc), _one(k));
        assertEq(collector.totals(address(usdc)).settled, 100);
    }
}
