// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {RewardDistributor} from "../../src/economics/RewardDistributor.sol";

/// Pre-audit hardening: kills the Gambit mutants of RewardDistributor that
/// survived the original suite.
contract EconomicsHardeningTest is EconomicsFixture {
    function test_proposeRoot_recordsProposalTime() public {
        uint256 e0 = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        vm.warp(distributor.epochEnd(e0) + 123);
        vm.prank(publisher);
        distributor.proposeRoot(e0, keccak256("root"), 7, keccak256("snapshot"));
        RewardDistributor.EpochRoot memory r = distributor.getRoot(e0);
        assertEq(r.proposedAt, uint64(block.timestamp), "proposedAt is the proposal time");
        assertEq(r.activatesAt, uint64(block.timestamp + CHALLENGE_WINDOW));
        assertEq(r.snapshotHash, keccak256("snapshot"));
        assertEq(r.totalEligibleWeight, 7);
        assertTrue(r.proposed);
    }

    /// An expired epoch whose funding was fully claimed has nothing to move: expireUnclaimed reverts, nothing changes.
    function test_expireUnclaimed_fullyClaimed_reverts() public {
        vm.prank(policyAdmin);
        distributor.setUnclaimedExpiry(90 days);
        uint256 e = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000); // 500_000 to rewards
        bytes32[] memory l = _leaves(e, _pair(alice, bob), address(usdc), _amts(300_000, 200_000));
        _publishAndActivate(e, _root(l), 2);
        distributor.claim(e, alice, address(usdc), 300_000, _proof(l, 0));
        distributor.claim(e, bob, address(usdc), 200_000, _proof(l, 1));
        vm.warp(block.timestamp + 90 days);
        vm.expectRevert(RewardDistributor.ZeroAmount.selector);
        distributor.expireUnclaimed(e, address(usdc));
        assertEq(distributor.retained(address(usdc)), 0);
        assertEq(distributor.retainedOut(e, address(usdc)), 0);
    }
}
