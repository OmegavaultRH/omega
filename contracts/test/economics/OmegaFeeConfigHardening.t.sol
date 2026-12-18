// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";

/// Pre-audit hardening: tests that kill the Gambit mutants of
/// OmegaFeeConfig that survived the original suite, and cover its untested revert branches. Synthetic addresses only.
contract OmegaFeeConfigHardeningTest is Test {
    OmegaFeeConfig internal cfg;
    address internal owner = makeAddr("omegaMultisig");
    address internal guardian = makeAddr("feeGuardian");
    address internal stranger = makeAddr("stranger");
    address internal a = makeAddr("stableA");
    address internal b = makeAddr("stableB");
    address internal c = makeAddr("stableC");

    bytes32 internal constant SWAP_STANDARD = keccak256("SWAP_STANDARD");
    bytes32 internal constant SWAP_STABLE = keccak256("SWAP_STABLE");

    function setUp() public {
        vm.warp(1_800_000_000);
        bytes32[] memory p = new bytes32[](2);
        uint16[] memory bps = new uint16[](2);
        (p[0], bps[0]) = (SWAP_STANDARD, 30);
        (p[1], bps[1]) = (SWAP_STABLE, 0);
        address[] memory s = new address[](3);
        (s[0], s[1], s[2]) = (a, b, c);
        cfg = new OmegaFeeConfig(owner, guardian, address(0), p, bps, s);
    }

    // ------------------------------------------------------------------ timelock queue

    /// applyTimelock with nothing queued must revert; otherwise anyone could set the timelock to 0.
    function test_applyTimelock_nothingQueued_reverts() public {
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 48 hours);
    }

    function test_applyTimelock_clearsQueue_andCannotReapply() public {
        vm.prank(owner);
        uint64 eta = cfg.setTimelock(24 hours);
        assertEq(cfg.pendingTimelock(), 24 hours);
        assertEq(cfg.pendingTimelockEta(), eta);
        vm.warp(eta);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 24 hours);
        assertEq(cfg.pendingTimelock(), 0, "pending delay cleared");
        assertEq(cfg.pendingTimelockEta(), 0, "pending eta cleared");
        // A second apply must not set the timelock to the (cleared) pending value 0.
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 24 hours);
    }

    function test_setTimelock_bounds_andCancel() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.TimelockOutOfBounds.selector, uint64(24 hours - 1)));
        cfg.setTimelock(24 hours - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.TimelockOutOfBounds.selector, uint64(14 days + 1)));
        cfg.setTimelock(14 days + 1);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.cancelTimelock();
        cfg.setTimelock(30 hours);
        cfg.cancelTimelock();
        vm.stopPrank();
        assertEq(cfg.pendingTimelock(), 0);
        assertEq(cfg.pendingTimelockEta(), 0);
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.cancelTimelock();
    }

    // ------------------------------------------------------------------ fee queue

    function test_setFee_zeroProduct_and_cancelNothing() public {
        vm.startPrank(owner);
        vm.expectRevert(OmegaFeeConfig.ZeroProduct.selector);
        cfg.setFee(bytes32(0), 1);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.cancelFee(SWAP_STANDARD);
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.cancelFee(SWAP_STANDARD);
    }

    /// With the guardian unset (address(0)), nobody but the owner can use the guardian powers.
    function test_guardianZero_isNobody() public {
        vm.prank(owner);
        cfg.setGuardian(address(0));
        assertEq(cfg.guardian(), address(0));
        vm.prank(address(0));
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.zeroAll();
    }

    function test_setGuardian_storesNewGuardian() public {
        address g2 = makeAddr("guardian2");
        vm.prank(owner);
        cfg.setGuardian(g2);
        assertEq(cfg.guardian(), g2);
        vm.prank(guardian);
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.zeroAll();
        vm.prank(g2);
        cfg.zeroAll();
        assertEq(cfg.feeBps(SWAP_STANDARD), 0);
    }

    /// zeroAll only emits FeeSet for products whose fee actually changes.
    function test_zeroAll_emitsOnlyForNonZero() public {
        vm.recordLogs();
        vm.prank(guardian);
        cfg.zeroAll();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 feeSets;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics[0] == OmegaFeeConfig.FeeSet.selector) ++feeSets;
        }
        assertEq(feeSets, 1, "only SWAP_STANDARD (30 -> 0); SWAP_STABLE was already 0");
    }

    function test_constructor_duplicateProduct_countedOnce() public {
        bytes32[] memory p = new bytes32[](2);
        uint16[] memory bps = new uint16[](2);
        (p[0], bps[0]) = (SWAP_STANDARD, 30);
        (p[1], bps[1]) = (SWAP_STANDARD, 20);
        OmegaFeeConfig d = new OmegaFeeConfig(owner, guardian, address(0), p, bps, new address[](0));
        assertEq(d.products().length, 1);
        assertEq(d.feeBps(SWAP_STANDARD), 20, "last value wins");
    }

    function test_constructor_rejects() public {
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory bps = new uint16[](1);
        (p[0], bps[0]) = (SWAP_STANDARD, 101);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.FeeAboveCap.selector, uint16(101)));
        new OmegaFeeConfig(owner, guardian, address(0), p, bps, new address[](0));
        vm.expectRevert(OmegaFeeConfig.ZeroAddress.selector);
        new OmegaFeeConfig(address(0), guardian, address(0), new bytes32[](0), new uint16[](0), new address[](0));
        vm.expectRevert(OmegaFeeConfig.LengthMismatch.selector);
        new OmegaFeeConfig(owner, guardian, address(0), p, new uint16[](0), new address[](0));
        address[] memory s = new address[](2);
        (s[0], s[1]) = (a, a);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.AlreadyStable.selector, a));
        new OmegaFeeConfig(owner, guardian, address(0), new bytes32[](0), new uint16[](0), s);
    }

    // ------------------------------------------------------------------ stable set

    function test_addStable_zeroAddress_reverts() public {
        vm.prank(owner);
        vm.expectRevert(OmegaFeeConfig.ZeroAddress.selector);
        cfg.addStable(address(0));
    }

    function test_queueStableRemoval_notStable_reverts() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotStable.selector, stranger));
        cfg.queueStableRemoval(stranger);
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.cancelStableRemoval(a);
        vm.prank(owner);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.cancelStableRemoval(a);
    }

    function _remove(address t) internal {
        vm.prank(owner);
        uint64 eta = cfg.queueStableRemoval(t);
        vm.warp(eta);
        cfg.applyStableRemoval(t);
    }

    /// Removing a middle element must remove exactly that token (swap-with-last), not the first or another one.
    function test_applyStableRemoval_middle_removesExactlyThatToken() public {
        _remove(b);
        address[] memory s = cfg.stables();
        assertEq(s.length, 2);
        assertEq(s[0], a);
        assertEq(s[1], c, "last element moved into the gap");
        assertFalse(cfg.isStable(b));
        assertTrue(cfg.isStable(a) && cfg.isStable(c));
        assertEq(cfg.stableRemovalEta(b), 0, "queue entry cleared");
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyStableRemoval(b);
    }

    function test_applyStableRemoval_last_and_readd() public {
        _remove(c);
        address[] memory s = cfg.stables();
        assertEq(s.length, 2);
        assertEq(s[0], a);
        assertEq(s[1], b);
        // Re-adding a removed token is a plain add (no stale queue entry to cancel).
        vm.recordLogs();
        vm.prank(owner);
        cfg.addStable(c);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1, "only StableAdded");
        assertEq(logs[0].topics[0], OmegaFeeConfig.StableAdded.selector);
        assertEq(cfg.stables().length, 3);
    }

    function test_acceptOwnership_onlyPending() public {
        vm.prank(owner);
        cfg.transferOwnership(stranger);
        vm.prank(guardian);
        vm.expectRevert(OmegaFeeConfig.NotPendingOwner.selector);
        cfg.acceptOwnership();
        vm.prank(stranger);
        cfg.acceptOwnership();
        assertEq(cfg.owner(), stranger);
        assertEq(cfg.pendingOwner(), address(0));
        // transferOwnership(0) cancels: nobody (not even address(0)) can accept.
        vm.prank(stranger);
        cfg.transferOwnership(address(0));
        vm.prank(address(0));
        vm.expectRevert(OmegaFeeConfig.NotPendingOwner.selector);
        cfg.acceptOwnership();
    }
}
