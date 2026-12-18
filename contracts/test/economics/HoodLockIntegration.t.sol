// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RobinhoodLocker} from "../../src/mocks/RobinhoodLocker.sol";
import {HoodLockEligibilityAdapter} from "../../src/economics/HoodLockEligibilityAdapter.sol";
import {IRobinhoodLockerView} from "../../src/economics/interfaces/IRobinhoodLockerView.sol";
import {TestOMEGA} from "../../src/mocks/TestOMEGA.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// Fork-free integration: the local copy of HoodLock's RobinhoodLocker + the read-only adapter.
contract HoodLockIntegrationTest is Test {
    RobinhoodLocker internal locker;
    HoodLockEligibilityAdapter internal adapter;
    TestOMEGA internal omega;
    MockERC20 internal other;

    address internal hoodFees = makeAddr("hoodFees");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    uint256 internal constant FEE = 0.005 ether; // matches mainnet fee() read on 2026-12-14
    uint256 internal start;

    function setUp() public {
        vm.warp(1_754_265_600);
        start = block.timestamp;
        locker = new RobinhoodLocker(FEE, hoodFees);
        omega = new TestOMEGA();
        other = new MockERC20("Other (test)", "OTH", 18);
        adapter = new HoodLockEligibilityAdapter(IRobinhoodLockerView(address(locker)), address(omega));
        vm.deal(alice, 1 ether);
        vm.deal(bob, 1 ether);
        vm.deal(carol, 1 ether);
    }

    function _lock(address who, address token, uint256 amount, uint256 duration) internal returns (uint256 id) {
        MockERC20(token).mint(who, amount);
        vm.startPrank(who);
        MockERC20(token).approve(address(locker), amount);
        id = locker.lock{value: FEE}(token, amount, block.timestamp + duration);
        vm.stopPrank();
    }

    function _ids(uint256 a, uint256 b, uint256 c) internal pure returns (uint256[] memory r) {
        r = new uint256[](3);
        r[0] = a;
        r[1] = b;
        r[2] = c;
    }

    function test_constructor_zero() public {
        vm.expectRevert(HoodLockEligibilityAdapter.ZeroAddress.selector);
        new HoodLockEligibilityAdapter(IRobinhoodLockerView(address(0)), address(omega));
    }

    function test_fullLifecycle() public {
        uint256 a0 = _lock(alice, address(omega), 100e18, 30 days);
        uint256 b0 = _lock(bob, address(omega), 50e18, 10 days);
        uint256 a1 = _lock(alice, address(other), 1_000e18, 30 days); // not $OMEGA → ineligible
        assertEq(hoodFees.balance, 3 * FEE);

        // created
        (address[] memory owners, uint256[] memory amts) = adapter.eligibleByOwner(_ids(a0, b0, a1));
        assertEq(owners.length, 2);
        assertEq(owners[0], alice);
        assertEq(amts[0], 100e18);
        assertEq(owners[1], bob);
        assertEq(amts[1], 50e18);
        (, uint256 x) = adapter.eligibleAmount(a1);
        assertEq(x, 0);

        // ownership transferred alice → carol
        vm.prank(alice);
        locker.transferLockOwnership(a0, carol);
        (owners, amts) = adapter.eligibleByOwner(_ids(a0, b0, a1));
        assertEq(owners[0], carol);
        assertEq(amts[0], 100e18);
        // Quirk: alice's index still lists a0, but the adapter re-checks the owner.
        uint256[] memory aliceIdx = locker.locksByOwner(alice);
        assertEq(aliceIdx.length, 2);
        assertEq(aliceIdx[0], a0);
        (uint256 aliceElig,) = adapter.eligibleForOwnerFromIndex(alice);
        assertEq(aliceElig, 0, "stale locksByOwner entry ignored");
        (uint256 carolElig, uint256[] memory carolIds) = adapter.eligibleForOwnerFromIndex(carol);
        assertEq(carolElig, 100e18);
        assertEq(carolIds.length, 1);
        assertEq(adapter.eligibleForOwner(alice, _ids(a0, b0, a1)), 0);
        assertEq(adapter.eligibleForOwner(carol, _ids(a0, b0, a1)), 100e18);

        // extended: bob extends before his original unlock; still eligible after original time
        vm.prank(bob);
        locker.extend(b0, start + 60 days);
        vm.warp(start + 10 days + 1);
        assertEq(adapter.eligibleForOwner(bob, _ids(a0, b0, a1)), 50e18);

        // unlock time passed but not withdrawn → ineligible (policy item, see docs/reward-policy.md)
        vm.warp(start + 30 days);
        (, x) = adapter.eligibleAmount(a0);
        assertEq(x, 0, "unlockTime <= now is not eligible");
        (address o,) = adapter.eligibleAmount(a0);
        assertEq(o, carol);

        // withdrawn → ineligible, stays ineligible
        vm.prank(carol);
        locker.withdraw(a0);
        assertEq(omega.balanceOf(carol), 100e18);
        (, x) = adapter.eligibleAmount(a0);
        assertEq(x, 0);
        (owners, amts) = adapter.eligibleByOwner(_ids(a0, b0, a1));
        assertEq(owners.length, 1);
        assertEq(owners[0], bob);
    }

    function test_transferBackAndForth_dedupes() public {
        uint256 id = _lock(alice, address(omega), 10e18, 30 days);
        vm.prank(alice);
        locker.transferLockOwnership(id, bob);
        vm.prank(bob);
        locker.transferLockOwnership(id, alice);
        uint256[] memory idx = locker.locksByOwner(alice);
        assertEq(idx.length, 2, "id listed twice for alice");
        (uint256 total, uint256[] memory ids) = adapter.eligibleForOwnerFromIndex(alice);
        assertEq(total, 10e18, "counted once");
        assertEq(ids.length, 1);
        (uint256 bobTotal,) = adapter.eligibleForOwnerFromIndex(bob);
        assertEq(bobTotal, 0);
        // duplicate ids in caller input are counted once too
        (address[] memory owners, uint256[] memory amts) = adapter.eligibleByOwner(_ids(id, id, id));
        assertEq(owners.length, 1);
        assertEq(amts[0], 10e18);
        assertEq(adapter.eligibleForOwner(alice, _ids(id, id, id)), 10e18);
    }

    function test_multipleLocksSameOwner_aggregate() public {
        uint256 a = _lock(alice, address(omega), 1e18, 5 days);
        uint256 b = _lock(alice, address(omega), 2e18, 20 days);
        uint256 c = _lock(alice, address(omega), 3e18, 40 days);
        (address[] memory owners, uint256[] memory amts) = adapter.eligibleByOwner(_ids(a, b, c));
        assertEq(owners.length, 1);
        assertEq(amts[0], 6e18);
        vm.warp(block.timestamp + 6 days);
        (, amts) = adapter.eligibleByOwner(_ids(a, b, c));
        assertEq(amts[0], 5e18);
    }

    function test_nonexistentLockIneligible() public view {
        (address o, uint256 amt) = adapter.eligibleAmount(12345);
        assertEq(o, address(0));
        assertEq(amt, 0);
        (address[] memory owners,) = adapter.eligibleByOwner(_ids(7, 8, 9));
        assertEq(owners.length, 0);
    }

    function test_feeOnTransferOmegaWouldRecordReceived() public {
        // HoodLock records the amount actually received; the adapter reports that recorded amount.
        uint256 id = _lock(alice, address(omega), 5e18, 1 days);
        (address o, uint256 amt) = adapter.eligibleAmount(id);
        assertEq(o, alice);
        (,, uint256 recorded,,) = locker.locks(id);
        assertEq(amt, recorded);
    }
}
