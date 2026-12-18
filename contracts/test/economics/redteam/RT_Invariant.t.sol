// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {EconomicsFixture} from "../utils/EconomicsFixture.sol";
import {RedTeamHandler} from "./RedTeamHandler.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {AssetTransfer} from "../../../src/economics/lib/AssetTransfer.sol";

/// Red-team invariant campaign (runs >= 2000, depth >= 50). The fixed invariants:
///   - split exactly 40/50/10 of cumulative settled, no pre-split deduction, dust in [0,2];
///   - conservation: every contract's balance == its liability + unsolicited donations, exactly;
///   - no admin/team/backend/attacker path moves funds or redirects the split (attacker balance 0,
///     team funds only to the disclosed destination, reserve only into recorded purchases);
///   - each reward claim at most once; replays across epochs/assets never pay;
///   - purchases and burns are separate records and reconcile;
///   - the buyback guardian survives and no instant keeper/market/1-wei-quote path succeeds (RT-06/RT-07).
/// forge-config: default.invariant.runs = 2000
/// forge-config: default.invariant.depth = 50
/// forge-config: default.invariant.fail-on-revert = true
contract RT_InvariantTest is EconomicsFixture {
    using AssetTransfer for address;

    RedTeamHandler internal h;
    address[] internal assetList;
    address internal attacker = makeAddr("attacker");
    address internal donor = makeAddr("donor");

    function setUp() public override {
        super.setUp();
        assetList.push(address(usdc));
        assetList.push(address(weth));
        assetList.push(NATIVE);
        bytes32 product = keccak256("omega.product.redteam");
        h = new RedTeamHandler(
            RedTeamHandler.Deps({
                collector: collector,
                router: router,
                reserve: reserve,
                executor: executor,
                burnVerifier: burnVerifier,
                distributor: distributor,
                team: team,
                lock: lock,
                market: market,
                admin: admin,
                keeper: keeper,
                publisher: publisher,
                guardian: guardian,
                policyAdmin: policyAdmin,
                teamOperator: teamOperator,
                attacker: attacker,
                donor: donor,
                product: product,
                buybackGuardian: buybackGuardian
            }),
            assetList,
            [alice, bob, carol]
        );
        vm.startPrank(admin);
        collector.registerProduct(product, address(h), keccak256("redteam product"));
        team.proposeDestination(teamWallet, keccak256("disclosure"));
        vm.stopPrank();
        vm.prank(policyAdmin);
        distributor.setUnclaimedExpiry(90 days);
        vm.warp(block.timestamp + TEAM_TIMELOCK);
        team.activateDestination();

        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](20);
        sel[0] = RedTeamHandler.collect.selector;
        sel[1] = RedTeamHandler.refund.selector;
        sel[2] = RedTeamHandler.repointAttack.selector;
        sel[3] = RedTeamHandler.settle.selector;
        sel[4] = RedTeamHandler.warp.selector;
        sel[5] = RedTeamHandler.donate.selector;
        sel[6] = RedTeamHandler.buyback.selector;
        sel[7] = RedTeamHandler.publishRoot.selector;
        sel[8] = RedTeamHandler.veto.selector;
        sel[9] = RedTeamHandler.claim.selector;
        sel[10] = RedTeamHandler.replay.selector;
        sel[11] = RedTeamHandler.expire.selector;
        sel[12] = RedTeamHandler.retainZero.selector;
        sel[13] = RedTeamHandler.reallocate.selector;
        sel[14] = RedTeamHandler.teamWithdraw.selector;
        sel[15] = RedTeamHandler.roleChaos.selector;
        sel[16] = RedTeamHandler.settle.selector; // weight settlement and claims higher
        sel[17] = RedTeamHandler.claim.selector;
        sel[18] = RedTeamHandler.collect.selector;
        sel[19] = RedTeamHandler.buybackConfigChaos.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    function invariant_RT_noForbiddenActionSucceeded() public view {
        assertEq(h.violations(), 0, "a forbidden action succeeded");
    }

    /// Exact conservation: balance == liability + donations for every contract and asset.
    function invariant_RT_exactConservation() public view {
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            FeeCollector.AssetTotals memory t = collector.totals(a);
            assertEq(t.received, h.ghostCollected(a));
            assertEq(t.refunded, h.ghostRefunded(a));
            assertEq(t.received - t.refunded, t.settled + t.pending);
            assertEq(a.balanceOf(address(collector)), t.pending + h.donated(a, address(collector)), "collector");
            assertEq(a.balanceOf(address(router)), router.dust(a) + h.donated(a, address(router)), "router");
            assertEq(a.balanceOf(address(reserve)), reserve.accounted(a) + h.donated(a, address(reserve)), "reserve");
            assertEq(
                a.balanceOf(address(distributor)), distributor.accounted(a) + h.donated(a, address(distributor)), "distributor"
            );
            assertEq(a.balanceOf(address(team)), team.accounted(a) + h.donated(a, address(team)), "team");
            assertEq(a.balanceOf(address(executor)), h.donated(a, address(executor)), "executor holds nothing of its own");
        }
    }

    /// Split: each bucket's lifetime credit is exactly floor(C·bps/10000); nothing deducted before it.
    function invariant_RT_splitExact() public view {
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            uint256 s = collector.totals(a).settled;
            RevenueRouter.Ledger memory l = router.ledger(a);
            assertEq(l.cumulativeSettled, s);
            assertEq(reserve.totalCredited(a), s * 4000 / 10_000);
            assertEq(distributor.totalCredited(a), s * 5000 / 10_000);
            assertEq(team.totalCredited(a), s * 1000 / 10_000);
            assertLe(router.dust(a), 2);
            assertEq(reserve.totalCredited(a) + distributor.totalCredited(a) + team.totalCredited(a) + router.dust(a), s);
        }
    }

    /// Outflows only to their legitimate destinations.
    function invariant_RT_outflowsOnlyToLegitimateDestinations() public view {
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            assertEq(a.balanceOf(attacker), 0, "attacker received funds");
            assertEq(a.balanceOf(teamWallet), team.totalWithdrawn(a), "team only to disclosed destination");
            assertEq(team.totalCredited(a), team.accounted(a) + team.totalWithdrawn(a));
            assertEq(reserve.totalCredited(a), reserve.accounted(a) + reserve.totalReleased(a));
            assertEq(executor.totalSpent(a), reserve.totalReleased(a), "reserve only into purchases");
            uint256 paid = a.balanceOf(alice) + a.balanceOf(bob) + a.balanceOf(carol);
            assertEq(paid, h.ghostClaimed(a), "claimants paid exactly what was claimed");
            assertEq(distributor.totalCredited(a), distributor.accounted(a) + h.ghostClaimed(a));
        }
        assertEq(
            executor.totalLockPurchased(),
            burnVerifier.totalQueued() + burnVerifier.totalSupplyBurned() + burnVerifier.totalIrrecoverable(),
            "purchase and burn records reconcile"
        );
        assertGe(lock.balanceOf(address(burnVerifier)), burnVerifier.totalQueued());
    }

    /// Distributor sub-ledgers: claims within allocation; Σ available + retained == accounted.
    function invariant_RT_rewardLedger() public view {
        uint256 first = h.firstEpoch();
        uint256 cur = distributor.currentEpoch();
        for (uint256 i = 0; i < assetList.length; ++i) {
            address a = assetList[i];
            uint256 sum;
            for (uint256 e = first; e <= cur + 3; ++e) {
                uint256 f = distributor.funding(e, a);
                uint256 c = distributor.claimed(e, a);
                uint256 ro = distributor.retainedOut(e, a);
                assertLe(c + ro, f, "claims + retained-out <= funding");
                sum += f - c - ro;
            }
            assertEq(sum + distributor.retained(a), distributor.accounted(a), "reward ledger reconciles");
        }
    }

    /// The guardian (the only check on roots) can never be removed by anyone but a guardian.
    function invariant_RT_guardianSurvives() public view {
        assertTrue(distributor.hasRole(distributor.ROOT_GUARDIAN_ROLE(), guardian));
        assertEq(distributor.guardianCount(), 1);
        assertFalse(distributor.hasRole(distributor.ROOT_PUBLISHER_ROLE(), attacker));
        assertFalse(distributor.hasRole(bytes32(0), attacker));
    }

    /// The buyback guardian (the veto on delayed configuration) survives; no instant keeper for the attacker.
    function invariant_RT_buybackGuardianSurvives() public view {
        assertTrue(executor.hasRole(executor.BUYBACK_GUARDIAN_ROLE(), buybackGuardian));
        assertEq(executor.guardianCount(), 1);
        assertFalse(executor.hasRole(executor.KEEPER_ROLE(), attacker));
        assertFalse(executor.allowedAdapter(attacker));
    }

    function afterInvariant() external view {
        console2.log("settles", h.okSettles(), "refunds", h.okRefunds());
        console2.log("claims", h.okClaims(), "buybacks", h.okBuybacks());
        console2.log("expires", h.okExpires(), "reallocs", h.okReallocs());
        console2.log("blocked attacks", h.blockedAttacks(), "rooted", h.rootedLength());
    }
}
