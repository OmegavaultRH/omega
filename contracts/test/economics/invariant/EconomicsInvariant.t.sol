// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {EconomicsFixture} from "../utils/EconomicsFixture.sol";
import {EconomicsHandler} from "./EconomicsHandler.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {AssetTransfer} from "../../../src/economics/lib/AssetTransfer.sol";

contract EconomicsInvariantTest is EconomicsFixture {
    using AssetTransfer for address;

    EconomicsHandler internal handler;
    address[] internal assetList;

    function setUp() public override {
        super.setUp();
        assetList.push(address(usdc));
        assetList.push(address(weth));
        assetList.push(NATIVE);
        bytes32 product = keccak256("omega.product.invariant");
        handler = new EconomicsHandler(
            EconomicsHandler.Deps({
                collector: collector,
                router: router,
                reserve: reserve,
                executor: executor,
                burnVerifier: burnVerifier,
                distributor: distributor,
                team: team,
                lock: lock,
                market: market,
                keeper: keeper,
                publisher: publisher,
                teamOperator: teamOperator,
                product: product
            }),
            assetList,
            [alice, bob, carol]
        );
        vm.startPrank(admin);
        collector.registerProduct(product, address(handler), keccak256("invariant product"));
        team.proposeDestination(teamWallet, keccak256("disclosure"));
        vm.stopPrank();
        vm.warp(block.timestamp + TEAM_TIMELOCK);
        team.activateDestination();

        targetContract(address(handler));
        bytes4[] memory sel = new bytes4[](8);
        sel[0] = EconomicsHandler.collect.selector;
        sel[1] = EconomicsHandler.refund.selector;
        sel[2] = EconomicsHandler.settle.selector;
        sel[3] = EconomicsHandler.warp.selector;
        sel[4] = EconomicsHandler.buyback.selector;
        sel[5] = EconomicsHandler.publishRoot.selector;
        sel[6] = EconomicsHandler.claim.selector;
        sel[7] = EconomicsHandler.teamWithdraw.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
    }

    /// receipts − refunds == settled + pending (per asset), and matches the handler's ghosts.
    function invariant_conservation() public view {
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            FeeCollector.AssetTotals memory t = collector.totals(a);
            assertEq(t.received - t.refunded, t.settled + t.pending, "receipts - refunds == settled + pending");
            assertEq(t.received, handler.ghostCollected(a), "no double count on retry");
            assertEq(t.refunded, handler.ghostRefunded(a));
            assertGe(a.balanceOf(address(collector)), t.pending, "pending is backed");
        }
    }

    /// settled == buyback + rewards + team + dust, each bucket is exactly its floor share.
    function invariant_splitExact() public view {
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            uint256 s = collector.totals(a).settled;
            RevenueRouter.Ledger memory l = router.ledger(a);
            assertEq(l.cumulativeSettled, s);
            uint256 b = reserve.totalCredited(a);
            uint256 r = distributor.totalCredited(a);
            uint256 t = team.totalCredited(a);
            uint256 dust = router.dust(a);
            assertEq(b + r + t + dust, s, "buckets + dust == settled");
            assertEq(b, s * 4000 / 10_000);
            assertEq(r, s * 5000 / 10_000);
            assertEq(t, s * 1000 / 10_000, "team == floor(10%)");
            assertLe(t * 10_000, s * 1000, "team never exceeds 10%");
            assertLe(dust, 2);
            assertEq(a.balanceOf(address(router)), dust, "router holds exactly the dust");
        }
    }

    /// No bucket underflow / unbacked liability.
    function invariant_bucketsBacked() public view {
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            assertGe(a.balanceOf(address(reserve)), reserve.accounted(a));
            assertEq(reserve.totalCredited(a), reserve.accounted(a) + reserve.totalReleased(a));
            assertEq(executor.totalSpent(a), reserve.totalReleased(a), "released only into purchases");
            assertGe(a.balanceOf(address(distributor)), distributor.accounted(a));
            assertEq(distributor.totalCredited(a), distributor.accounted(a) + handler.ghostClaimed(a));
            assertGe(a.balanceOf(address(team)), team.accounted(a));
            assertEq(team.totalCredited(a), team.accounted(a) + team.totalWithdrawn(a));
            assertEq(team.totalWithdrawn(a), handler.ghostTeamWithdrawn(a));
            assertEq(a.balanceOf(address(executor)), 0, "executor never holds funds between txs");
        }
        assertEq(
            executor.totalLockPurchased(),
            burnVerifier.totalQueued() + burnVerifier.totalSupplyBurned(),
            "every purchased LOCK is queued or burned"
        );
        assertGe(lock.balanceOf(address(burnVerifier)), burnVerifier.totalQueued());
    }

    /// Claims never exceed an epoch's allocation; distributor sub-ledgers reconcile.
    function invariant_claimsWithinAllocation() public view {
        uint256 first = handler.firstEpoch();
        uint256 cur = distributor.currentEpoch();
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            uint256 sum;
            for (uint256 e = first; e <= cur; ++e) {
                uint256 f = distributor.funding(e, a);
                uint256 c = distributor.claimed(e, a);
                uint256 ro = distributor.retainedOut(e, a);
                assertLe(c + ro, f, "claims <= epoch allocation");
                sum += f - c - ro;
            }
            assertEq(sum + distributor.retained(a), distributor.accounted(a), "distributor ledger reconciles");
        }
    }

    function invariant_noDoubleClaims() public view {
        assertEq(handler.doubleClaimSucceeded(), 0);
    }

    function afterInvariant() external view {
        console2.log("settles", handler.okSettles(), "refunds", handler.okRefunds());
        console2.log("buybacks ok", handler.okBuybacks(), "failed (kept reserved)", handler.failedBuybacks());
        console2.log("claims ok", handler.okClaims(), "rooted epochs", handler.rootedLength());
    }
}
