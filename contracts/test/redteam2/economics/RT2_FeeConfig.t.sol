// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";

/// Red-team round 2 (2026-12-15): OmegaFeeConfig timelock / guardian / stable-set attacks.
contract RT2FeeConfigTest is Test {
    OmegaFeeConfig internal cfg;
    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal stranger = makeAddr("stranger");
    address internal usdg = makeAddr("usdg");
    address internal weth = makeAddr("weth");

    bytes32 internal constant STD = keccak256("SWAP_STANDARD");
    bytes32 internal constant STABLE = keccak256("SWAP_STABLE");
    bytes32 internal constant NEWP = keccak256("SWAP_LIMIT_ORDER");

    function setUp() public {
        vm.warp(1_800_000_000);
        bytes32[] memory p = new bytes32[](2);
        uint16[] memory b = new uint16[](2);
        (p[0], b[0]) = (STD, 30);
        (p[1], b[1]) = (STABLE, 10);
        address[] memory s = new address[](1);
        s[0] = usdg;
        cfg = new OmegaFeeConfig(owner, guardian, address(0), p, b, s);
    }

    // ------------------------------------------------------------------ RT2-E-01 (fixed)

    /// zeroAll promised "every queued increase cancelled", but it only walked the known-product list. A queued FIRST
    /// rate of a new product survived the emergency and anyone could apply it after the timelock.
    function test_RT2E01_zeroAllCancelsQueuedNewProductRate() public {
        vm.prank(owner);
        cfg.setFee(NEWP, 100); // new product, queued
        vm.prank(owner);
        cfg.setFee(STD, 80); // known product increase, queued

        vm.prank(guardian);
        cfg.zeroAll();

        (uint16 bps, uint64 eta) = cfg.pendingFee(NEWP);
        assertEq(eta, 0, "new-product pending must read as cancelled");
        assertEq(bps, 0);

        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyFee(NEWP);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyFee(STD);
        assertEq(cfg.feeBps(NEWP), 0);
        assertFalse(cfg.isProduct(NEWP));
        // A cancelled new-product entry cannot be "cancelled" again either.
        vm.prank(guardian);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.cancelFee(NEWP);
    }

    /// After zeroAll the owner can still queue again; the new entry follows the normal timelock.
    function test_RT2E01_requeueAfterZeroAllIsTimelocked() public {
        vm.prank(owner);
        cfg.setFee(NEWP, 50);
        vm.prank(guardian);
        cfg.zeroAll();
        vm.prank(owner);
        uint64 eta = cfg.setFee(NEWP, 40);
        assertEq(eta, block.timestamp + 48 hours);
        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta));
        cfg.applyFee(NEWP);
        vm.warp(eta);
        cfg.applyFee(NEWP);
        assertEq(cfg.feeBps(NEWP), 40);
    }

    // ------------------------------------------------------------------ timelock-bypass attempts (refuted)

    /// Decrease to 0 (immediate) then "increase back": still queued.
    function test_RT2E_decreaseThenIncreaseStillTimelocked() public {
        vm.startPrank(owner);
        assertEq(cfg.setFee(STD, 0), 0);
        uint64 eta = cfg.setFee(STD, 30);
        vm.stopPrank();
        assertGt(eta, 0);
        assertEq(cfg.feeBps(STD), 0);
    }

    /// Shortening the timelock is itself queued behind the current one, and an already queued increase keeps its eta.
    function test_RT2E_shortenTimelockDoesNotPullForwardQueuedIncrease() public {
        vm.prank(owner);
        uint64 tEta = cfg.setTimelock(24 hours);
        assertEq(cfg.timelock(), 48 hours);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(owner);
        uint64 fEta = cfg.setFee(STD, 100);
        assertGt(fEta, tEta);
        vm.warp(tEta);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 24 hours);
        (, uint64 e) = cfg.pendingFee(STD);
        assertEq(e, fEta, "queued eta unchanged");
        // Increase queued now uses 24 h, but nothing applies earlier than its own eta.
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, fEta));
        cfg.applyFee(STD);
    }

    /// Re-queuing a lower pending value restarts the eta (cannot "keep" an old eta while changing the value).
    function test_RT2E_requeueRestartsEta() public {
        vm.prank(owner);
        uint64 e1 = cfg.setFee(STD, 40);
        vm.warp(e1 - 1);
        vm.prank(owner);
        uint64 e2 = cfg.setFee(STD, 100);
        assertEq(e2, block.timestamp + 48 hours);
        vm.warp(e1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, e2));
        cfg.applyFee(STD);
    }

    /// The guardian has no raising power: setFee / setTimelock / addStable / queueStableRemoval / setGuardian refuse it.
    function test_RT2E_guardianCannotRaiseOrReconfigure() public {
        vm.startPrank(guardian);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.setFee(STD, 31);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.setTimelock(14 days);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.addStable(weth);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.queueStableRemoval(usdg);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.setGuardian(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.cancelTimelock();
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.zeroAll();
    }

    /// Removing the guardian (address(0)) does not let address(0)-sender calls through (no "zero guardian" bypass).
    function test_RT2E_zeroGuardianMeansNobody() public {
        vm.prank(owner);
        cfg.setGuardian(address(0));
        vm.prank(address(0));
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.zeroAll();
    }

    // ------------------------------------------------------------------ RT2-E-02 (Info, documented)

    /// Rule 6 assumes "adding a stable lowers fees". That holds only while SWAP_STABLE <= SWAP_STANDARD. Once the
    /// owner has (publicly, through the timelock) raised SWAP_STABLE above SWAP_STANDARD, addStable raises the quoted
    /// swapFeeBps of every pair of that token with a stable INSTANTLY. No on-chain contract reads swapFeeBps /
    /// isStable (the universal adapter has its own fixed stable set), so only the client display is affected.
    function test_RT2E02_addStableCanRaiseQuotedSwapFeeInstantly() public {
        vm.prank(owner);
        uint64 eta = cfg.setFee(STABLE, 100);
        vm.warp(eta);
        cfg.applyFee(STABLE);
        assertEq(cfg.swapFeeBps(weth, usdg), 30);
        vm.prank(owner);
        cfg.addStable(weth); // immediate
        assertEq(cfg.swapFeeBps(weth, usdg), 100, "quoted pair fee rose without a timelock");
    }

    // ------------------------------------------------------------------ RT2-E-03 (Info)

    /// Queued changes have no expiry: a forgotten (never cancelled) increase can be applied by anyone much later.
    function test_RT2E03_queuedIncreaseNeverExpires() public {
        vm.prank(owner);
        cfg.setFee(STD, 100);
        vm.warp(block.timestamp + 3 * 365 days);
        vm.prank(stranger);
        cfg.applyFee(STD);
        assertEq(cfg.feeBps(STD), 100);
    }

    // ------------------------------------------------------------------ fuzz: no increase without a due queue entry

    struct Ghost {
        uint16 bps;
        uint64 eta;
        bool live;
    }

    mapping(bytes32 => Ghost) internal ghost;

    /// Random sequences of owner / guardian / anyone operations. Property: a product's fee only ever goes up through
    /// applyFee of an entry that was queued at least the then-current timelock earlier and not cancelled/zeroed since.
    function testFuzz_RT2E_feeNeverRisesWithoutDueQueue(uint256 seed) public {
        bytes32[3] memory ps = [STD, STABLE, NEWP];
        for (uint256 i = 0; i < 40; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            bytes32 p = ps[seed % 3];
            uint256 op = (seed >> 8) % 7;
            uint16 before = cfg.feeBps(p);
            if (op == 0) {
                uint16 bps = uint16((seed >> 16) % 101);
                vm.prank(owner);
                uint64 eta = cfg.setFee(p, bps);
                if (eta != 0) ghost[p] = Ghost(bps, eta, true);
            } else if (op == 1) {
                vm.prank(guardian);
                cfg.zeroAll();
                ghost[STD].live = false;
                ghost[STABLE].live = false;
                ghost[NEWP].live = false;
            } else if (op == 2) {
                try cfg.applyFee(p) {
                    assertTrue(ghost[p].live, "applied an entry that was cancelled");
                    assertGe(block.timestamp, ghost[p].eta);
                    assertEq(cfg.feeBps(p), ghost[p].bps);
                    ghost[p].live = false;
                } catch {}
            } else if (op == 3) {
                vm.prank(guardian);
                try cfg.cancelFee(p) {
                    ghost[p].live = false;
                } catch {}
            } else if (op == 4) {
                vm.warp(block.timestamp + (seed >> 24) % 3 days);
            } else if (op == 5) {
                uint64 d = uint64(24 hours + (seed >> 32) % (13 days));
                vm.prank(owner);
                cfg.setTimelock(d);
            } else {
                try cfg.applyTimelock() {} catch {}
            }
            if (op != 2 && op != 0) assertLe(cfg.feeBps(p), before, "rose outside applyFee");
        }
    }
}
