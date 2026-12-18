// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {RewardDistributor} from "../../src/economics/RewardDistributor.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {AssetTransfer} from "../../src/economics/lib/AssetTransfer.sol";

contract ToggleReceiver {
    bool public accept;

    function setAccept(bool a) external {
        accept = a;
    }

    receive() external payable {
        require(accept, "rejecting");
    }
}

contract RewardDistributorTest is EconomicsFixture {
    uint256 internal e0; // epoch funded in tests

    function setUp() public override {
        super.setUp();
        e0 = distributor.currentEpoch();
    }

    /// Fund e0 with 1_000_000 usdc of fees → 500_000 rewards.
    function _fund() internal {
        _collectAndSettle(address(usdc), 1_000_000);
        assertEq(distributor.funding(e0, address(usdc)), 500_000);
    }

    function _twoLeafRoot(uint256 a, uint256 b) internal view returns (bytes32[] memory leaves) {
        leaves = _leaves(e0, _pair(alice, bob), address(usdc), _amts(a, b));
    }

    // ---------------------------------------------------------------- config

    function test_defaultEpochMath() public view {
        assertEq(distributor.EPOCH_ORIGIN(), 345_600);
        assertEq(distributor.EPOCH_LENGTH(), 7 days);
        assertEq(distributor.epochAt(345_600), 0);
        assertEq(distributor.epochAt(345_600 + 7 days - 1), 0);
        assertEq(distributor.epochAt(345_600 + 7 days), 1);
        assertEq(distributor.epochAt(0), 0);
        assertEq(distributor.epochStart(e0), T0, "T0 is a Monday 00:00 UTC boundary");
        assertEq(distributor.epochEnd(e0), T0 + 7 days);
        assertEq(distributor.unclaimedExpiry(), 0, "retained, no expiry by default");
    }

    function test_nonDefaultEpochConfig_dailyFromCustomOrigin() public {
        // Daily epochs starting 2025-08-06T13:00:00Z (hour-aligned, not a Monday).
        uint256 origin = T0 + 2 days + 13 hours;
        RewardDistributor d = new RewardDistributor(admin, 1 days, origin, 1 days, 0);
        assertEq(d.epochAt(origin), 0);
        assertEq(d.epochAt(origin + 1 days - 1), 0);
        assertEq(d.epochAt(origin + 1 days), 1);
        assertEq(d.epochAt(origin + 10 days + 5), 10);
        assertEq(d.epochStart(3), origin + 3 days);
        assertEq(d.epochEnd(3), origin + 4 days);
        assertEq(d.epochAt(origin - 1), 0, "pre-origin time maps to epoch 0");
    }

    function test_nonDefaultEpochConfig_endToEndClaim() public {
        // 10-day epochs from a custom hour-aligned origin, with a 120-day unclaimed expiry.
        uint256 origin = T0 + 5 hours;
        RewardDistributor d = new RewardDistributor(admin, 1 days, origin, 10 days, 120 days);
        vm.startPrank(admin);
        d.bindRouter(address(this));
        d.grantRole(d.ROOT_PUBLISHER_ROLE(), publisher);
        d.grantRole(d.ROOT_GUARDIAN_ROLE(), guardian); // proposeRoot requires a guardian (red-team RT-05)
        vm.stopPrank();
        vm.warp(origin + 3 days);
        usdc.mint(address(d), 1_000);
        d.onAllocation(address(usdc), 1_000);
        assertEq(d.funding(0, address(usdc)), 1_000);

        bytes32 leaf = d.leafHash(0, alice, address(usdc), 1_000);
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.EpochNotClosed.selector, 0));
        d.proposeRoot(0, leaf, 1, bytes32(0));
        vm.warp(origin + 10 days);
        vm.prank(publisher);
        d.proposeRoot(0, leaf, 1, bytes32(0));
        assertEq(d.getRoot(0).unclaimedExpiry, 120 days);
        vm.warp(block.timestamp + 1 days);
        d.claim(0, alice, address(usdc), 1_000, new bytes32[](0));
        assertEq(usdc.balanceOf(alice), 1_000);
    }

    function test_constructor_validation() public {
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.InvalidChallengeWindow.selector, 1 hours));
        new RewardDistributor(admin, 1 hours, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.InvalidChallengeWindow.selector, 15 days));
        new RewardDistributor(admin, 15 days, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.InvalidEpochConfig.selector, EPOCH_ORIGIN, 23 hours));
        new RewardDistributor(admin, 1 days, EPOCH_ORIGIN, 23 hours, 0);
        vm.expectRevert(
            abi.encodeWithSelector(RewardDistributor.InvalidEpochConfig.selector, EPOCH_ORIGIN, 1 days + 30 minutes)
        );
        new RewardDistributor(admin, 1 days, EPOCH_ORIGIN, 1 days + 30 minutes, 0);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.InvalidEpochConfig.selector, EPOCH_ORIGIN + 1, 7 days));
        new RewardDistributor(admin, 1 days, EPOCH_ORIGIN + 1, 7 days, 0);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.InvalidExpiry.selector, uint64(30 days)));
        new RewardDistributor(admin, 1 days, EPOCH_ORIGIN, 7 days, 30 days);
        vm.expectRevert(Roles.ZeroAddress.selector);
        new RewardDistributor(address(0), 1 days, EPOCH_ORIGIN, 7 days, 0);
    }

    // ---------------------------------------------------------------- funding

    function test_fundingGoesToCurrentEpoch() public {
        _fund();
        assertEq(distributor.funding(e0 + 1, address(usdc)), 0);
    }

    // ---------------------------------------------------------------- roots

    function test_proposeRoot_reverts() public {
        _fund();
        bytes32[] memory leaves = _twoLeafRoot(1, 2);
        bytes32 root = _root(leaves);
        vm.startPrank(publisher);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.EpochNotClosed.selector, e0));
        distributor.proposeRoot(e0, root, 10, bytes32(0));
        vm.warp(distributor.epochEnd(e0));
        vm.expectRevert(RewardDistributor.InvalidRoot.selector);
        distributor.proposeRoot(e0, root, 0, bytes32(0));
        vm.expectRevert(RewardDistributor.InvalidRoot.selector);
        distributor.proposeRoot(e0, bytes32(0), 10, bytes32(0));
        distributor.proposeRoot(e0, root, 10, keccak256("snap"));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootAlreadyProposed.selector, e0));
        distributor.proposeRoot(e0, root, 10, bytes32(0));
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, distributor.ROOT_PUBLISHER_ROLE(), stranger));
        vm.prank(stranger);
        distributor.proposeRoot(e0 + 5, root, 10, bytes32(0));
        RewardDistributor.EpochRoot memory r = distributor.getRoot(e0);
        assertEq(r.root, root);
        assertEq(r.snapshotHash, keccak256("snap"));
        assertEq(r.totalEligibleWeight, 10);
        assertEq(r.activatesAt, block.timestamp + CHALLENGE_WINDOW);
        assertFalse(distributor.isRootActive(e0));
    }

    function test_veto_thenRepropose() public {
        _fund();
        vm.warp(distributor.epochEnd(e0));
        vm.prank(publisher);
        distributor.proposeRoot(e0, keccak256("bad root"), 10, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, distributor.ROOT_GUARDIAN_ROLE(), publisher));
        vm.prank(publisher);
        distributor.vetoRoot(e0, bytes32(0));
        vm.expectEmit(address(distributor));
        emit RewardDistributor.RootVetoed(e0, keccak256("bad root"), keccak256("reason"));
        vm.prank(guardian);
        distributor.vetoRoot(e0, keccak256("reason"));
        assertFalse(distributor.getRoot(e0).proposed);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.NotProposed.selector, e0));
        vm.prank(guardian);
        distributor.vetoRoot(e0, bytes32(0));

        bytes32[] memory leaves = _twoLeafRoot(300_000, 200_000);
        _publishAndActivate(e0, _root(leaves), 500);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ChallengeWindowOver.selector, e0));
        vm.prank(guardian);
        distributor.vetoRoot(e0, bytes32(0));
        assertTrue(distributor.isRootActive(e0));
    }

    // ---------------------------------------------------------------- claims

    function test_claim_success_and_noDoubleClaim() public {
        _fund();
        bytes32[] memory leaves = _twoLeafRoot(300_000, 200_000);
        _publishAndActivate(e0, _root(leaves), 500);
        vm.expectEmit(address(distributor));
        emit RewardDistributor.Claimed(e0, alice, address(usdc), 300_000);
        vm.prank(stranger); // anyone may submit; funds go to the account
        distributor.claim(e0, alice, address(usdc), 300_000, _proof(leaves, 0));
        distributor.claim(e0, bob, address(usdc), 200_000, _proof(leaves, 1));
        assertEq(usdc.balanceOf(alice), 300_000);
        assertEq(usdc.balanceOf(bob), 200_000);
        assertEq(distributor.claimed(e0, address(usdc)), 500_000);
        assertEq(distributor.accounted(address(usdc)), 0);
        assertTrue(distributor.hasClaimed(e0, alice, address(usdc)));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.AlreadyClaimed.selector, e0, alice, address(usdc)));
        distributor.claim(e0, alice, address(usdc), 300_000, _proof(leaves, 0));
    }

    function test_claim_reverts() public {
        _fund();
        bytes32[] memory leaves = _twoLeafRoot(300_000, 200_000);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootNotActive.selector, e0));
        distributor.claim(e0, alice, address(usdc), 300_000, _proof(leaves, 0));
        vm.warp(distributor.epochEnd(e0));
        vm.prank(publisher);
        distributor.proposeRoot(e0, _root(leaves), 500, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootNotActive.selector, e0));
        distributor.claim(e0, alice, address(usdc), 300_000, _proof(leaves, 0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e0, alice, address(usdc), 300_001, _proof(leaves, 0));
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e0, bob, address(usdc), 300_000, _proof(leaves, 0));
        vm.expectRevert(RewardDistributor.ZeroAmount.selector);
        distributor.claim(e0, alice, address(usdc), 0, _proof(leaves, 0));
        vm.expectRevert(RewardDistributor.ZeroAccount.selector);
        distributor.claim(e0, address(0), address(usdc), 1, _proof(leaves, 0));
    }

    function test_claim_cappedByEpochFunding() public {
        _fund(); // 500_000 available
        bytes32[] memory leaves = _twoLeafRoot(400_000, 400_000); // over-allocated root
        _publishAndActivate(e0, _root(leaves), 800);
        distributor.claim(e0, alice, address(usdc), 400_000, _proof(leaves, 0));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ClaimExceedsAllocation.selector, 400_000, 100_000));
        distributor.claim(e0, bob, address(usdc), 400_000, _proof(leaves, 1));
    }

    function test_claim_nativeFailedThenRetry() public {
        _collectAndSettle(NATIVE, 2 ether); // 1 ether rewards
        ToggleReceiver acct = new ToggleReceiver();
        address[] memory accts = new address[](1);
        accts[0] = address(acct);
        uint256[] memory amts = new uint256[](1);
        amts[0] = 1 ether;
        bytes32[] memory leaves = _leaves(e0, accts, NATIVE, amts);
        _publishAndActivate(e0, _root(leaves), 1);
        vm.expectRevert(abi.encodeWithSelector(AssetTransfer.NativeTransferFailed.selector, address(acct)));
        distributor.claim(e0, address(acct), NATIVE, 1 ether, _proof(leaves, 0));
        assertFalse(distributor.hasClaimed(e0, address(acct), NATIVE), "failed claim leaves no trace");
        acct.setAccept(true);
        distributor.claim(e0, address(acct), NATIVE, 1 ether, _proof(leaves, 0));
        assertEq(address(acct).balance, 1 ether);
    }

    // ---------------------------------------------------------------- zero eligible + retained

    function test_zeroEligible_retainedNeverTeam() public {
        _fund();
        uint256 teamBefore = team.accounted(address(usdc));
        vm.warp(distributor.epochEnd(e0));
        vm.prank(publisher);
        distributor.proposeRoot(e0, bytes32(0), 0, keccak256("empty snapshot"));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootNotActive.selector, e0));
        distributor.retainZeroEligible(e0, address(usdc));
        vm.warp(block.timestamp + CHALLENGE_WINDOW);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ZeroEligibleEpoch.selector, e0));
        distributor.claim(e0, alice, address(usdc), 1, new bytes32[](0));
        uint256 moved = distributor.retainZeroEligible(e0, address(usdc));
        assertEq(moved, 500_000);
        assertEq(distributor.retained(address(usdc)), 500_000);
        assertEq(distributor.available(e0, address(usdc)), 0);
        assertEq(distributor.accounted(address(usdc)), 500_000, "still held by distributor");
        assertEq(team.accounted(address(usdc)), teamBefore, "never diverted to team");
        vm.expectRevert(RewardDistributor.ZeroAmount.selector);
        distributor.retainZeroEligible(e0, address(usdc));
    }

    function test_retainZeroEligible_rejectsNormalEpoch() public {
        _fund();
        _publishAndActivate(e0, keccak256("r"), 1);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.NotZeroEligibleEpoch.selector, e0));
        distributor.retainZeroEligible(e0, address(usdc));
    }

    function test_reallocateRetained() public {
        test_zeroEligible_retainedNeverTeam();
        uint256 cur = distributor.currentEpoch();
        vm.startPrank(policyAdmin);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.EpochClosed.selector, e0));
        distributor.reallocateRetained(address(usdc), 1, e0);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ExceedsRetained.selector, 500_001, 500_000));
        distributor.reallocateRetained(address(usdc), 500_001, cur);
        vm.expectRevert(RewardDistributor.ZeroAmount.selector);
        distributor.reallocateRetained(address(usdc), 0, cur);
        distributor.reallocateRetained(address(usdc), 200_000, cur);
        vm.stopPrank();
        assertEq(distributor.retained(address(usdc)), 300_000);
        assertEq(distributor.funding(cur, address(usdc)), 200_000);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, distributor.POLICY_ADMIN_ROLE(), stranger));
        vm.prank(stranger);
        distributor.reallocateRetained(address(usdc), 1, cur);
    }

    // ---------------------------------------------------------------- unclaimed expiry

    function test_unclaimedExpiry_defaultNone() public {
        _fund();
        _publishAndActivate(e0, keccak256("r"), 1);
        vm.warp(block.timestamp + 3650 days);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.NoExpiry.selector, e0));
        distributor.expireUnclaimed(e0, address(usdc));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.NotProposed.selector, e0 + 1));
        distributor.expireUnclaimed(e0 + 1, address(usdc));
    }

    function test_unclaimedExpiry_prospectiveAndRetained() public {
        _fund();
        // Root for e0 proposed BEFORE the policy change keeps "no expiry".
        bytes32[] memory leaves = _twoLeafRoot(300_000, 200_000);
        _publishAndActivate(e0, _root(leaves), 500);
        vm.startPrank(policyAdmin);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.InvalidExpiry.selector, uint64(10 days)));
        distributor.setUnclaimedExpiry(10 days);
        distributor.setUnclaimedExpiry(90 days);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, distributor.POLICY_ADMIN_ROLE(), stranger));
        vm.prank(stranger);
        distributor.setUnclaimedExpiry(0);
        assertEq(distributor.getRoot(e0).unclaimedExpiry, 0);

        // Fund the current epoch and root it AFTER the change: it carries 90 days.
        uint256 e1 = distributor.currentEpoch();
        _collectAndSettle(address(usdc), 1_000_000);
        bytes32[] memory l1 = _leaves(e1, _pair(alice, bob), address(usdc), _amts(250_000, 250_000));
        _publishAndActivate(e1, _root(l1), 2);
        assertEq(distributor.getRoot(e1).unclaimedExpiry, 90 days);
        distributor.claim(e1, alice, address(usdc), 250_000, _proof(l1, 0));
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.NotExpired.selector, e1));
        distributor.expireUnclaimed(e1, address(usdc));
        vm.warp(block.timestamp + 90 days);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ClaimWindowClosed.selector, e1));
        distributor.claim(e1, bob, address(usdc), 250_000, _proof(l1, 1));
        assertEq(distributor.expireUnclaimed(e1, address(usdc)), 250_000);
        assertEq(distributor.retained(address(usdc)), 250_000);
        // e0 has no expiry: bob can still claim there.
        distributor.claim(e0, bob, address(usdc), 200_000, _proof(leaves, 1));
    }
}
