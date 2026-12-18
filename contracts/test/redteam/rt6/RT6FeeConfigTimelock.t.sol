// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";

/// RT6-F-01 (Low, live OmegaFeeConfig 0x6338…67aD2): the notice period promised by rule 4 ("shortening the timelock is
/// queued behind the CURRENT timelock") and by the rationale of rule 3 ("every rise is public at least `timelock`
/// before it can bind anyone") is computed once, when a change is queued. Later changes of the timelock do not move
/// queued entries:
///   (a) a queued timelock DECREASE survives a later immediate INCREASE: the owner queues 48 h -> 24 h, then raises to
///       14 d (immediate, looks protective), and 48 h later anyone applies the old entry: the timelock is 24 h,
///       although readers of `timelock()` were told 14 d for most of that time;
///   (b) a fee increase queued under a short timelock keeps its early eta after the timelock is lengthened.
/// Nothing is hidden (every step emits an event and `pendingTimelock*` / `pendingFee` are public), the floor is still
/// MIN_TIMELOCK (24 h), the 1 % ceiling holds, and signed quotes bind feeBps, so no user can be over-charged on a quote
/// they signed. The impact is a weaker-than-documented notice guarantee for watchers that read only `timelock()`.
/// Live state 2026-12-17: timelock 48 h, pendingTimelockEta 0, no pending SWAP_STANDARD change.
contract RT6FeeConfigTimelockTest is Test {
    OmegaFeeConfig internal cfg;
    address internal owner = makeAddr("owner");
    bytes32 internal constant SWAP_STANDARD = keccak256("SWAP_STANDARD");

    function setUp() public {
        vm.warp(1_800_000_000);
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory b = new uint16[](1);
        p[0] = SWAP_STANDARD;
        b[0] = 30;
        cfg = new OmegaFeeConfig(owner, address(0), address(0), p, b, new address[](0));
    }

    function test_RT6F01a_queuedTimelockDecreaseSurvivesLaterIncrease() public {
        uint256 t0 = block.timestamp;
        vm.startPrank(owner);
        uint64 eta = cfg.setTimelock(24 hours); // queued behind the current 48 h
        assertEq(eta, t0 + 48 hours);
        cfg.setTimelock(14 days); // immediate: lengthening
        vm.stopPrank();
        assertEq(cfg.timelock(), 14 days, "everyone now reads 14 days");

        // 48 h later (not 14 d) anyone applies the old queued decrease.
        vm.warp(t0 + 48 hours);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 24 hours, "14 d -> 24 h after only 48 h");

        // and an increase queued now binds after 24 h, i.e. 72 h after the '14 days' announcement.
        vm.prank(owner);
        uint64 feeEta = cfg.setFee(SWAP_STANDARD, 100);
        assertEq(feeEta, t0 + 72 hours);
        vm.warp(feeEta);
        cfg.applyFee(SWAP_STANDARD);
        assertEq(cfg.feeBps(SWAP_STANDARD), 100);
    }

    function test_RT6F01b_queuedIncreaseKeepsEtaAfterTimelockIncrease() public {
        uint256 t0 = block.timestamp;
        vm.startPrank(owner);
        uint64 eta = cfg.setFee(SWAP_STANDARD, 100); // queued for t0 + 48 h
        cfg.setTimelock(14 days); // immediate
        vm.stopPrank();
        vm.warp(eta);
        cfg.applyFee(SWAP_STANDARD);
        assertEq(cfg.feeBps(SWAP_STANDARD), 100, "applied 48 h after queueing although timelock() said 14 d");
        assertEq(uint256(eta), t0 + 48 hours);
    }

    /// The mitigation the runbook asks for: cancel the queued decrease before (or with) any lengthening.
    function test_RT6F01_mitigation_cancelBeforeLengthening() public {
        vm.startPrank(owner);
        cfg.setTimelock(24 hours);
        cfg.cancelTimelock();
        cfg.setTimelock(14 days);
        vm.stopPrank();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 14 days);
    }

    /// zeroAll (the emergency stop) cancels queued fee increases but not a queued timelock decrease.
    function test_RT6F01c_zeroAllLeavesTimelockDecreaseQueued() public {
        vm.startPrank(owner);
        cfg.setTimelock(24 hours);
        cfg.zeroAll();
        vm.stopPrank();
        (uint64 pending, uint64 pEta) = (cfg.pendingTimelock(), cfg.pendingTimelockEta());
        assertEq(pending, 24 hours);
        assertGt(pEta, 0);
    }
}
