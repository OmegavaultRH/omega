// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";

/// Unit + fuzz tests of the governed fee table (docs/economics/fees.md). Synthetic addresses only.
contract OmegaFeeConfigTest is Test {
    OmegaFeeConfig internal cfg;
    address internal owner = makeAddr("omegaMultisig");
    address internal guardian = makeAddr("feeGuardian");
    address internal stranger = makeAddr("stranger");
    address internal sinkAddr = makeAddr("bridgeFeeSink");
    address internal usdg = makeAddr("USDG");
    address internal usdc = makeAddr("USDC");
    address internal weth = makeAddr("WETH");

    bytes32 internal SWAP_STANDARD = keccak256("SWAP_STANDARD");
    bytes32 internal SWAP_STABLE = keccak256("SWAP_STABLE");
    bytes32 internal SWAP_SHIELDED = keccak256("SWAP_SHIELDED");
    bytes32 internal POOL_DEPOSIT = keccak256("POOL_DEPOSIT");
    bytes32 internal RELAY_MARGIN = keccak256("RELAY_MARGIN");
    bytes32 internal BRIDGE_FAST = keccak256("BRIDGE_FAST");

    function setUp() public {
        vm.warp(1_800_000_000);
        cfg = _deploy();
    }

    /// The founder-approved starting values (docs/economics/fees.md §2).
    function _deploy() internal returns (OmegaFeeConfig) {
        bytes32[] memory p = new bytes32[](6);
        uint16[] memory b = new uint16[](6);
        (p[0], b[0]) = (SWAP_STANDARD, 30);
        (p[1], b[1]) = (SWAP_STABLE, 10);
        (p[2], b[2]) = (SWAP_SHIELDED, 50);
        (p[3], b[3]) = (POOL_DEPOSIT, 25);
        (p[4], b[4]) = (RELAY_MARGIN, 10);
        (p[5], b[5]) = (BRIDGE_FAST, 10);
        address[] memory s = new address[](2);
        (s[0], s[1]) = (usdg, usdc);
        return new OmegaFeeConfig(owner, guardian, sinkAddr, p, b, s);
    }

    // ------------------------------------------------------------------ construction

    function test_startingValues() public view {
        assertEq(cfg.feeBps(SWAP_STANDARD), 30);
        assertEq(cfg.feeBps(SWAP_STABLE), 10);
        assertEq(cfg.feeBps(SWAP_SHIELDED), 50);
        assertEq(cfg.feeBps(POOL_DEPOSIT), 25);
        assertEq(cfg.feeBps(RELAY_MARGIN), 10);
        assertEq(cfg.feeBps(BRIDGE_FAST), 10);
        assertEq(cfg.feeBps(keccak256("UNKNOWN")), 0);
        assertEq(cfg.timelock(), 48 hours);
        assertEq(cfg.products().length, 6);
        assertEq(cfg.owner(), owner);
        assertEq(cfg.feeRecipient(), sinkAddr);
        assertEq(cfg.SWAP_STANDARD(), SWAP_STANDARD);
        assertEq(cfg.POOL_DEPOSIT(), POOL_DEPOSIT);
    }

    function test_interfaceCompatible() public view {
        assertEq(IOmegaFeeConfig(address(cfg)).feeBps(SWAP_STANDARD), 30);
    }

    function test_constructor_rejectsAboveCap() public {
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory b = new uint16[](1);
        (p[0], b[0]) = (SWAP_STANDARD, 101);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.FeeAboveCap.selector, uint16(101)));
        new OmegaFeeConfig(owner, address(0), address(0), p, b, new address[](0));
    }

    function test_constructor_rejectsZeroOwnerAndMismatch() public {
        vm.expectRevert(OmegaFeeConfig.ZeroAddress.selector);
        new OmegaFeeConfig(address(0), address(0), address(0), new bytes32[](0), new uint16[](0), new address[](0));
        vm.expectRevert(OmegaFeeConfig.LengthMismatch.selector);
        new OmegaFeeConfig(owner, address(0), address(0), new bytes32[](1), new uint16[](0), new address[](0));
    }

    // ------------------------------------------------------------------ decreases are immediate

    function test_decrease_isImmediate() public {
        vm.prank(owner);
        uint64 eta = cfg.setFee(SWAP_STANDARD, 20);
        assertEq(eta, 0);
        assertEq(cfg.feeBps(SWAP_STANDARD), 20);
        vm.prank(owner);
        cfg.setFee(SWAP_STANDARD, 0);
        assertEq(cfg.feeBps(SWAP_STANDARD), 0);
    }

    // ------------------------------------------------------------------ increases are timelocked

    function test_increase_isQueuedAndAppliesAfterTimelock() public {
        vm.prank(owner);
        vm.expectEmit(true, false, false, true);
        emit OmegaFeeConfig.FeeIncreaseQueued(SWAP_STANDARD, 30, 40, uint64(block.timestamp + 48 hours));
        uint64 eta = cfg.setFee(SWAP_STANDARD, 40);
        assertEq(eta, block.timestamp + 48 hours);
        assertEq(cfg.feeBps(SWAP_STANDARD), 30, "increase must not apply at once");
        (uint16 pb, uint64 pe) = cfg.pendingFee(SWAP_STANDARD);
        assertEq(pb, 40);
        assertEq(pe, eta);

        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta));
        cfg.applyFee(SWAP_STANDARD);

        vm.warp(eta);
        vm.prank(stranger); // anyone may apply a due change
        cfg.applyFee(SWAP_STANDARD);
        assertEq(cfg.feeBps(SWAP_STANDARD), 40);
        (, pe) = cfg.pendingFee(SWAP_STANDARD);
        assertEq(pe, 0);
    }

    function test_newProduct_isTimelocked() public {
        bytes32 np = keccak256("SWAP_LIMIT_ORDER");
        vm.prank(owner);
        cfg.setFee(np, 0); // even a 0 rate for a new product is queued (it adds a product)
        assertFalse(cfg.isProduct(np));
        vm.warp(block.timestamp + 48 hours);
        cfg.applyFee(np);
        assertTrue(cfg.isProduct(np));
        assertEq(cfg.products().length, 7);
    }

    function test_increase_aboveCapRejected() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.FeeAboveCap.selector, uint16(101)));
        cfg.setFee(SWAP_STANDARD, 101);
    }

    function test_requeue_restartsEta() public {
        vm.prank(owner);
        uint64 eta1 = cfg.setFee(SWAP_STANDARD, 40);
        vm.warp(block.timestamp + 47 hours);
        vm.prank(owner);
        uint64 eta2 = cfg.setFee(SWAP_STANDARD, 35);
        assertEq(eta2, block.timestamp + 48 hours);
        vm.warp(eta1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta2));
        cfg.applyFee(SWAP_STANDARD);
    }

    function test_cancel_byOwnerOrGuardian() public {
        vm.prank(owner);
        cfg.setFee(SWAP_STANDARD, 40);
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.cancelFee(SWAP_STANDARD);
        vm.prank(guardian);
        cfg.cancelFee(SWAP_STANDARD);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyFee(SWAP_STANDARD);
        assertEq(cfg.feeBps(SWAP_STANDARD), 30);
    }

    function test_onlyOwnerSets() public {
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.setFee(SWAP_STANDARD, 0);
        vm.prank(guardian);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.setFee(SWAP_STANDARD, 0);
    }

    // ------------------------------------------------------------------ emergency

    function test_zeroAll_zeroesEverythingAndCancelsIncreases() public {
        vm.prank(owner);
        cfg.setFee(SWAP_STANDARD, 60);
        vm.prank(guardian);
        cfg.zeroAll();
        bytes32[] memory ps = cfg.products();
        for (uint256 i = 0; i < ps.length; ++i) assertEq(cfg.feeBps(ps[i]), 0);
        (, uint64 eta) = cfg.pendingFee(SWAP_STANDARD);
        assertEq(eta, 0, "queued increase survived zeroAll");
        // restoring is an increase: timelocked again
        vm.prank(owner);
        cfg.setFee(SWAP_STANDARD, 30);
        assertEq(cfg.feeBps(SWAP_STANDARD), 0);
    }

    function test_zeroAll_strangerRejected() public {
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.zeroAll();
    }

    function test_noGuardian_zeroAddressCannotAct() public {
        vm.prank(owner);
        cfg.setGuardian(address(0));
        vm.prank(address(0));
        vm.expectRevert(OmegaFeeConfig.NotOwnerOrGuardian.selector);
        cfg.zeroAll();
    }

    // ------------------------------------------------------------------ timelock of the timelock

    function test_timelock_lengthenImmediate_shortenQueued() public {
        vm.startPrank(owner);
        assertEq(cfg.setTimelock(7 days), 0);
        assertEq(cfg.timelock(), 7 days);
        uint64 eta = cfg.setTimelock(24 hours);
        vm.stopPrank();
        assertEq(eta, block.timestamp + 7 days, "shortening waits the CURRENT timelock");
        assertEq(cfg.timelock(), 7 days);
        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta));
        cfg.applyTimelock();
        vm.warp(eta);
        cfg.applyTimelock();
        assertEq(cfg.timelock(), 24 hours);
    }

    function test_timelock_bounds() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.TimelockOutOfBounds.selector, uint64(24 hours - 1)));
        cfg.setTimelock(24 hours - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.TimelockOutOfBounds.selector, uint64(14 days + 1)));
        cfg.setTimelock(14 days + 1);
        cfg.setTimelock(24 hours);
        cfg.cancelTimelock();
        vm.stopPrank();
        assertEq(cfg.timelock(), 48 hours);
    }

    /// An increase queued under the long timelock keeps its eta even if the timelock later shortens.
    function test_queuedIncreaseKeepsEtaAfterTimelockShortens() public {
        vm.prank(owner);
        cfg.setTimelock(14 days);
        vm.prank(owner);
        uint64 eta = cfg.setFee(SWAP_STANDARD, 50);
        assertEq(eta, block.timestamp + 14 days);
    }

    // ------------------------------------------------------------------ stable set

    function test_stable_pairUsesStableFee() public {
        assertEq(cfg.swapFeeBps(usdg, usdc), 10);
        assertEq(cfg.swapFeeBps(usdg, weth), 30);
        assertEq(cfg.swapProduct(weth, usdc), SWAP_STANDARD);
    }

    function test_stable_addImmediate_removeTimelocked() public {
        vm.prank(owner);
        cfg.addStable(weth); // pretend; lowers fees → immediate
        assertEq(cfg.swapFeeBps(weth, usdc), 10);
        vm.prank(owner);
        uint64 eta = cfg.queueStableRemoval(weth);
        assertEq(cfg.swapFeeBps(weth, usdc), 10, "removal must not apply at once");
        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta));
        cfg.applyStableRemoval(weth);
        vm.warp(eta);
        cfg.applyStableRemoval(weth);
        assertEq(cfg.swapFeeBps(weth, usdc), 30);
        assertEq(cfg.stables().length, 2);
    }

    function test_stable_readdCancelsRemoval() public {
        vm.prank(owner);
        cfg.queueStableRemoval(usdg);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.AlreadyStable.selector, usdg));
        cfg.addStable(usdg);
        vm.prank(guardian);
        cfg.cancelStableRemoval(usdg);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(OmegaFeeConfig.NothingQueued.selector);
        cfg.applyStableRemoval(usdg);
    }

    function test_stable_bounded() public {
        vm.startPrank(owner);
        for (uint256 i = 0; i < 30; ++i) cfg.addStable(address(uint160(0x5000 + i)));
        vm.expectRevert(OmegaFeeConfig.TooManyStables.selector);
        cfg.addStable(address(0x9999));
        vm.stopPrank();
    }

    function test_products_bounded() public {
        vm.startPrank(owner);
        for (uint256 i = 0; i < 26; ++i) cfg.setFee(bytes32(i + 1), 1);
        vm.stopPrank();
        vm.warp(block.timestamp + 48 hours);
        for (uint256 i = 0; i < 26; ++i) cfg.applyFee(bytes32(i + 1));
        assertEq(cfg.products().length, 32);
        vm.prank(owner);
        vm.expectRevert(OmegaFeeConfig.TooManyProducts.selector);
        cfg.setFee(keccak256("one too many"), 1);
    }

    // ------------------------------------------------------------------ ownership (2-step)

    function test_ownership_twoStep() public {
        address next = makeAddr("newMultisig");
        vm.prank(owner);
        cfg.transferOwnership(next);
        assertEq(cfg.owner(), owner);
        vm.prank(stranger);
        vm.expectRevert(OmegaFeeConfig.NotPendingOwner.selector);
        cfg.acceptOwnership();
        vm.prank(next);
        cfg.acceptOwnership();
        assertEq(cfg.owner(), next);
        assertEq(cfg.pendingOwner(), address(0));
        vm.prank(owner);
        vm.expectRevert(OmegaFeeConfig.NotOwner.selector);
        cfg.setFee(SWAP_STANDARD, 0);
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_setFee_neverAboveCap_decreaseImmediate_increaseDelayed(uint16 bps, uint32 wait) public {
        uint16 before = cfg.feeBps(SWAP_STANDARD);
        vm.prank(owner);
        if (bps > 100) {
            vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.FeeAboveCap.selector, bps));
            cfg.setFee(SWAP_STANDARD, bps);
            return;
        }
        uint64 eta = cfg.setFee(SWAP_STANDARD, bps);
        if (bps <= before) {
            assertEq(eta, 0);
            assertEq(cfg.feeBps(SWAP_STANDARD), bps);
            return;
        }
        assertEq(cfg.feeBps(SWAP_STANDARD), before);
        vm.warp(block.timestamp + wait);
        if (wait < 48 hours) {
            vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta));
            cfg.applyFee(SWAP_STANDARD);
            assertEq(cfg.feeBps(SWAP_STANDARD), before);
        } else {
            cfg.applyFee(SWAP_STANDARD);
            assertEq(cfg.feeBps(SWAP_STANDARD), bps);
        }
        assertLe(cfg.feeBps(SWAP_STANDARD), cfg.MAX_FEE_BPS());
    }

    function testFuzz_timelock_alwaysWithinBounds(uint64 delay) public {
        vm.prank(owner);
        if (delay < 24 hours || delay > 14 days) {
            vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.TimelockOutOfBounds.selector, delay));
            cfg.setTimelock(delay);
            return;
        }
        uint64 eta = cfg.setTimelock(delay);
        if (eta != 0) {
            vm.warp(eta);
            cfg.applyTimelock();
        }
        assertEq(cfg.timelock(), delay);
    }
}
