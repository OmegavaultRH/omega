// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../utils/EconomicsFixture.sol";
import {RewardDistributor} from "../../../src/economics/RewardDistributor.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {MerkleProofLib} from "../../../src/economics/lib/MerkleProofLib.sol";
import {ReentrancyGuard} from "../../../src/economics/lib/ReentrancyGuard.sol";
import {Roles} from "../../../src/economics/lib/Roles.sol";
import {HookToken, IHookReceiver, EvilToken} from "./RedTeamMocks.sol";

/// Red team — RewardDistributor: epochs, roots, Merkle claims, expiry, retained ledger, roles.
contract RT_RewardsTest is EconomicsFixture, IHookReceiver {
    address internal attacker = makeAddr("attacker");
    HookToken internal hook;
    uint256 internal hookMode;
    bool internal hookOk;
    bytes internal hookRet;
    bytes32 internal pendingKey;
    bytes32[] internal hookProof;
    uint256 internal hookEpoch;

    function setUp() public override {
        super.setUp();
        hook = new HookToken();
        vm.prank(admin);
        registry.listAsset(address(hook), AssetRegistry.TokenClass.StandardERC20, 7);
    }

    function _fundCurrentEpoch(address asset, uint256 amount) internal returns (uint256 e) {
        e = distributor.currentEpoch();
        _collectAndSettle(asset, amount);
        assertEq(distributor.currentEpoch(), e, "test assumes no epoch rollover while funding");
    }

    /// Distributor sub-ledger identity: Σ_e available(e) + retained == accounted <= balance.
    function _assertLedger(address asset, uint256 fromEpoch) internal view {
        uint256 cur = distributor.currentEpoch();
        uint256 sum;
        for (uint256 e = fromEpoch; e <= cur + 60; ++e) sum += distributor.available(e, asset);
        assertEq(sum + distributor.retained(asset), distributor.accounted(asset), "ledger identity");
        assertGe(_bal(asset, address(distributor)), distributor.accounted(asset), "backed");
    }

    function _bal(address asset, address who) internal view returns (uint256) {
        return asset == NATIVE ? who.balance : EvilToken(asset).balanceOf(who);
    }

    // ------------------------------------------------------------------ RT-04 (confirmed, fixed)

    /// The policy admin parks retained funds in an epoch that can never close (or only in the far
    /// future): proposeRoot(epoch) would overflow / never be callable, freezing the funds forever.
    function test_RT04_reallocateRetainedHorizonIsBounded() public {
        uint256 e0 = _fundCurrentEpoch(address(usdc), 1_000_000);
        _publishAndActivate(e0, bytes32(0), 0);
        distributor.retainZeroEligible(e0, address(usdc));
        assertEq(distributor.retained(address(usdc)), 500_000);

        uint256 cur = distributor.currentEpoch();
        uint256 farFuture = cur + 10_000; // ~190 years of weekly epochs
        vm.prank(policyAdmin);
        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("TargetEpochTooFar(uint256)")), farFuture));
        distributor.reallocateRetained(address(usdc), 500_000, farFuture);

        uint256 unreachable = 2 ** 200;
        vm.prank(policyAdmin);
        vm.expectRevert();
        distributor.reallocateRetained(address(usdc), 500_000, unreachable);

        // Within the horizon it still works.
        vm.prank(policyAdmin);
        distributor.reallocateRetained(address(usdc), 500_000, cur + 1);
        assertEq(distributor.funding(cur + 1, address(usdc)), 500_000);
        _assertLedger(address(usdc), e0);
    }

    // ------------------------------------------------------------------ RT-05 (confirmed, fixed)

    /// Role escalation: the DEFAULT_ADMIN grants itself ROOT_PUBLISHER, revokes the guardian (the only
    /// check on roots) and pays an epoch's rewards to itself after the challenge window.
    function test_RT05_adminCannotRemoveGuardianToStealRewards() public {
        uint256 e0 = _fundCurrentEpoch(address(usdc), 2_000_000);
        bytes32 guardianRole = distributor.ROOT_GUARDIAN_ROLE();
        bytes32 publisherRole = distributor.ROOT_PUBLISHER_ROLE();

        vm.startPrank(admin);
        distributor.grantRole(publisherRole, admin); // allowed: publishing is checked by the guardian
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, guardianRole, admin));
        distributor.revokeRole(guardianRole, guardian);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, guardianRole, admin));
        distributor.grantRole(guardianRole, admin); // cannot pack the guardian set either
        vm.stopPrank();
        assertTrue(distributor.hasRole(guardianRole, guardian));

        // The malicious root is vetoed by the guardian that the admin could not remove.
        bytes32 leaf = distributor.leafHash(e0, admin, address(usdc), 1_000_000);
        vm.warp(distributor.epochEnd(e0));
        vm.prank(admin);
        distributor.proposeRoot(e0, leaf, 1, keccak256("evil"));
        vm.prank(guardian);
        distributor.vetoRoot(e0, keccak256("does not reproduce"));
        assertFalse(distributor.getRoot(e0).proposed);
    }

    /// Guardians are self-governing (rotation works) and the admin can only seed the first guardian.
    function test_RT05_guardianRotationAndBootstrap() public {
        address g2 = makeAddr("guardian2");
        bytes32 gr = distributor.ROOT_GUARDIAN_ROLE();
        vm.prank(guardian);
        distributor.grantRole(gr, g2);
        vm.prank(g2);
        distributor.revokeRole(gr, guardian);
        assertFalse(distributor.hasRole(gr, guardian));
        assertEq(distributor.guardianCount(), 1);

        // Fresh distributor: admin may seed exactly while no guardian exists.
        RewardDistributor d = new RewardDistributor(admin, CHALLENGE_WINDOW, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        vm.startPrank(admin);
        d.grantRole(gr, guardian);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, gr, admin));
        d.grantRole(gr, g2);
        vm.stopPrank();
        vm.prank(guardian);
        d.renounceRole(gr);
        assertEq(d.guardianCount(), 0);
        vm.prank(admin);
        d.grantRole(gr, g2); // re-seed allowed only because the set is empty
        assertEq(d.guardianCount(), 1);
    }

    /// No root can be proposed while nobody can veto it.
    function test_RT05_noRootWithoutGuardian() public {
        RewardDistributor d = new RewardDistributor(admin, CHALLENGE_WINDOW, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        bytes32 pr = d.ROOT_PUBLISHER_ROLE();
        vm.prank(admin);
        d.grantRole(pr, publisher);
        uint256 e = d.currentEpoch();
        vm.warp(d.epochEnd(e));
        vm.prank(publisher);
        vm.expectRevert(RewardDistributor.NoGuardian.selector);
        d.proposeRoot(e, keccak256("r"), 1, bytes32(0));
    }

    // ------------------------------------------------------------------ refuted: epoch boundaries

    function test_RT20_epochBoundaryFunding_andProposal() public {
        uint256 e = distributor.currentEpoch();
        uint256 end = distributor.epochEnd(e);
        bytes32 k1 = _collect(swapAdapter, SWAP, address(usdc), 1_000);
        bytes32 k2 = _collect(swapAdapter, SWAP, address(usdc), 2_000);

        vm.warp(end - 1);
        router.settle(address(usdc), _one(k1));
        assertEq(distributor.funding(e, address(usdc)), 500, "last second funds epoch e");
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.EpochNotClosed.selector, e));
        distributor.proposeRoot(e, keccak256("r"), 1, bytes32(0));

        vm.warp(end);
        router.settle(address(usdc), _one(k2));
        assertEq(distributor.funding(e, address(usdc)), 500, "closed epoch never re-funded");
        assertEq(distributor.funding(e + 1, address(usdc)), 1_000, "epochEnd belongs to e+1");
        vm.prank(publisher);
        distributor.proposeRoot(e, keccak256("r"), 1, bytes32(0));
        vm.prank(policyAdmin);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.EpochClosed.selector, e));
        distributor.reallocateRetained(address(usdc), 1, e);
    }

    function test_RT21_challengeWindowBoundaries() public {
        uint256 e = _fundCurrentEpoch(address(usdc), 1_000);
        bytes32 leaf = distributor.leafHash(e, alice, address(usdc), 500);
        vm.warp(distributor.epochEnd(e));
        vm.prank(publisher);
        distributor.proposeRoot(e, leaf, 1, bytes32(0));
        uint64 act = distributor.getRoot(e).activatesAt;

        vm.warp(act - 1);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootNotActive.selector, e));
        distributor.claim(e, alice, address(usdc), 500, new bytes32[](0));
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootAlreadyProposed.selector, e));
        distributor.proposeRoot(e, keccak256("other"), 1, bytes32(0));

        vm.warp(act);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ChallengeWindowOver.selector, e));
        distributor.vetoRoot(e, bytes32(0));
        distributor.claim(e, alice, address(usdc), 500, new bytes32[](0));
        assertEq(usdc.balanceOf(alice), 500);
    }

    function test_RT22_expiryBoundary_claimAndExpireMutuallyExclusive() public {
        vm.prank(policyAdmin);
        distributor.setUnclaimedExpiry(90 days);
        uint256 e = _fundCurrentEpoch(address(usdc), 1_000);
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(usdc), _amts(200, 300));
        _publishAndActivate(e, _root(leaves), 2);
        uint256 t = uint256(distributor.getRoot(e).activatesAt) + 90 days;

        vm.warp(t - 1);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.NotExpired.selector, e));
        distributor.expireUnclaimed(e, address(usdc));
        distributor.claim(e, alice, address(usdc), 200, _proof(leaves, 0));

        vm.warp(t);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ClaimWindowClosed.selector, e));
        distributor.claim(e, bob, address(usdc), 300, _proof(leaves, 1));
        assertEq(distributor.expireUnclaimed(e, address(usdc)), 300);
        assertEq(distributor.retained(address(usdc)), 300);
        // Retained can never go to a closed epoch or to the team.
        vm.prank(policyAdmin);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.EpochClosed.selector, e));
        distributor.reallocateRetained(address(usdc), 300, e);
        bytes32 policyRole = distributor.POLICY_ADMIN_ROLE();
        uint256 cur = distributor.currentEpoch();
        vm.prank(teamOperator);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, policyRole, teamOperator));
        distributor.reallocateRetained(address(usdc), 300, cur);
        assertEq(team.accounted(address(usdc)), 100, "team bucket unchanged: exactly its 10%");
        _assertLedger(address(usdc), e);
    }

    // ------------------------------------------------------------------ refuted: Merkle

    function test_RT23_proofReuseAcrossEpochsAssetsDistributorsChains() public {
        uint256 e = _fundCurrentEpoch(address(usdc), 10_000);
        _collectAndSettle(address(weth), 10_000);
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(usdc), _amts(1_000, 2_000));
        bytes32 root = _root(leaves);
        _publishAndActivate(e, root, 3);

        // Same (account, amount) for a different asset — same root.
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(weth), 1_000, _proof(leaves, 0));
        // Internal node presented as a leaf: impossible, the contract hashes the leaf itself; and a
        // proof that starts one level up does not verify for any (account, amount).
        bytes32[] memory p = _proof(leaves, 0);
        bytes32[] memory empty = new bytes32[](0);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(usdc), 1_000, empty);
        assertTrue(MerkleProofLib.hashPair(leaves[0], leaves[1]) == root);

        // A second distributor (e.g. a redeploy) with the same root: leaves bind address(this).
        RewardDistributor d2 = new RewardDistributor(admin, CHALLENGE_WINDOW, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        vm.startPrank(admin);
        d2.grantRole(d2.ROOT_GUARDIAN_ROLE(), guardian);
        d2.grantRole(d2.ROOT_PUBLISHER_ROLE(), publisher);
        d2.bindRouter(address(this));
        vm.stopPrank();
        usdc.mint(address(d2), 10_000);
        d2.onAllocation(address(usdc), 10_000);
        vm.warp(block.timestamp + 1);
        // fund d2 in epoch e is impossible now (closed) — fund current and propose same root there
        uint256 e2 = d2.currentEpoch();
        vm.warp(d2.epochEnd(e2));
        vm.prank(publisher);
        d2.proposeRoot(e2, root, 3, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        d2.claim(e2, alice, address(usdc), 1_000, p);

        // Chain id changes after a fork: proofs stop verifying.
        vm.chainId(999_999);
        vm.expectRevert(RewardDistributor.InvalidProof.selector);
        distributor.claim(e, alice, address(usdc), 1_000, p);
        vm.chainId(31337);
        distributor.claim(e, alice, address(usdc), 1_000, p);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.AlreadyClaimed.selector, e, alice, address(usdc)));
        distributor.claim(e, alice, address(usdc), 1_000, p);
    }

    /// Over-allocated root (publisher error or compromise): claims are capped by epoch funding, so other
    /// epochs and the retained ledger are never touched.
    function test_RT25_overAllocatedRootCannotDrainOtherEpochs() public {
        uint256 e = _fundCurrentEpoch(address(usdc), 1_000); // 500 to rewards
        vm.warp(distributor.epochEnd(e));
        _collectAndSettle(address(usdc), 100_000); // next epoch: 50_000
        bytes32 leaf = distributor.leafHash(e, attacker, address(usdc), 50_000);
        vm.prank(publisher);
        distributor.proposeRoot(e, leaf, 1, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.ClaimExceedsAllocation.selector, 50_000, 500));
        distributor.claim(e, attacker, address(usdc), 50_000, new bytes32[](0));
        _assertLedger(address(usdc), e);
    }

    // ------------------------------------------------------------------ refuted: reentrancy

    function onTokenHook(address from, address, uint256) external {
        if (from != address(distributor) || hookMode == 0) return;
        uint256 mode = hookMode;
        hookMode = 0;
        if (mode == 1) {
            // Cross-contract: settle a fresh receipt into the distributor mid-claim.
            (hookOk, hookRet) = address(router).call(abi.encodeCall(RevenueRouter.settle, (address(hook), _one(pendingKey))));
        } else if (mode == 2) {
            (hookOk, hookRet) = address(distributor).call(
                abi.encodeCall(RewardDistributor.claim, (hookEpoch, bob, address(hook), 300, hookProof))
            );
        }
    }

    function test_RT26_claimHookReentry_crossContractAndSameContract() public {
        uint256 e = distributor.currentEpoch();
        bytes32 k = _collect(swapAdapter, SWAP, address(hook), 2_000);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(address(hook), _one(k));
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(hook), _amts(200, 300));
        _publishAndActivate(e, _root(leaves), 2);
        pendingKey = _collect(swapAdapter, SWAP, address(hook), 4_000);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        hook.setHook(address(this));

        hookMode = 1;
        distributor.claim(e, alice, address(hook), 200, _proof(leaves, 0));
        assertTrue(hookOk, "cross-contract settle mid-claim is allowed");
        assertEq(hook.balanceOf(alice), 200);
        _assertLedger(address(hook), e);

        // Same-contract: during bob's claim transfer, re-enter claim (bob again) — must hit the guard.
        hookMode = 2;
        hookEpoch = e;
        hookProof = _proof(leaves, 1);
        distributor.claim(e, bob, address(hook), 300, _proof(leaves, 1));
        assertFalse(hookOk);
        assertEq(bytes4(hookRet), ReentrancyGuard.Reentrancy.selector);
        assertEq(hook.balanceOf(bob), 300, "paid exactly once");
        _assertLedger(address(hook), e);
    }

    /// Blocklisted claimant: only that claim fails; it can be retried later and nobody else is blocked.
    function test_RT27_blocklistedClaimantIsolated() public {
        EvilToken evil = new EvilToken();
        vm.prank(admin);
        registry.listAsset(address(evil), AssetRegistry.TokenClass.StandardERC20, 7);
        uint256 e = _fundCurrentEpoch(address(evil), 1_000);
        bytes32[] memory leaves = _leaves(e, _pair(alice, bob), address(evil), _amts(200, 300));
        _publishAndActivate(e, _root(leaves), 2);
        evil.setBlocked(alice, true);
        vm.expectRevert();
        distributor.claim(e, alice, address(evil), 200, _proof(leaves, 0));
        distributor.claim(e, bob, address(evil), 300, _proof(leaves, 1));
        evil.setBlocked(alice, false);
        distributor.claim(e, alice, address(evil), 200, _proof(leaves, 0));
        assertEq(evil.balanceOf(alice), 200);
    }
}
