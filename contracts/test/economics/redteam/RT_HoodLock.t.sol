// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RobinhoodLocker} from "../../../src/mocks/RobinhoodLocker.sol";
import {HoodLockEligibilityAdapter} from "../../../src/economics/HoodLockEligibilityAdapter.sol";
import {IRobinhoodLockerView} from "../../../src/economics/interfaces/IRobinhoodLockerView.sol";
import {TestOMEGA} from "../../../src/mocks/TestOMEGA.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {WritingLocker} from "./RedTeamMocks.sol";

/// Red team — HoodLock read-only adapter: read-only guarantee, locksByOwner quirk, unlockTime edges.
contract RT_HoodLockTest is Test {
    RobinhoodLocker internal locker;
    HoodLockEligibilityAdapter internal adapter;
    TestOMEGA internal omega;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    uint256 internal constant FEE = 0.005 ether;

    function setUp() public {
        vm.warp(1_754_265_600);
        locker = new RobinhoodLocker(FEE, makeAddr("hoodFees"));
        omega = new TestOMEGA();
        adapter = new HoodLockEligibilityAdapter(IRobinhoodLockerView(address(locker)), address(omega));
        vm.deal(alice, 1 ether);
        vm.deal(bob, 1 ether);
    }

    function _lock(address who, uint256 amount, uint256 duration) internal returns (uint256 id) {
        MockERC20(address(omega)).mint(who, amount);
        vm.startPrank(who);
        MockERC20(address(omega)).approve(address(locker), amount);
        id = locker.lock{value: FEE}(address(omega), amount, block.timestamp + duration);
        vm.stopPrank();
    }

    function _one(uint256 a) internal pure returns (uint256[] memory r) {
        r = new uint256[](1);
        r[0] = a;
    }

    /// RT-40: the adapter can only STATICCALL the locker. A locker whose "view" functions write state
    /// makes every adapter read revert — the adapter cannot change HoodLock state even by accident.
    function test_RT40_adapterIsStrictlyReadOnly() public {
        WritingLocker w = new WritingLocker();
        HoodLockEligibilityAdapter a = new HoodLockEligibilityAdapter(IRobinhoodLockerView(address(w)), address(2));
        vm.expectRevert();
        a.eligibleAmount(0);
        vm.expectRevert();
        a.eligibleForOwnerFromIndex(address(1));
        assertEq(w.writes(), 0);

        // And against the real locker copy: adapter calls leave the locker's storage untouched.
        uint256 id = _lock(alice, 100e18, 30 days);
        bytes32 slot0Before = vm.load(address(locker), bytes32(0));
        vm.record();
        adapter.eligibleAmount(id);
        adapter.eligibleByOwner(_one(id));
        adapter.eligibleForOwnerFromIndex(alice);
        (, bytes32[] memory writes) = vm.accesses(address(locker));
        assertEq(writes.length, 0, "no storage writes on the locker");
        assertEq(vm.load(address(locker), bytes32(0)), slot0Before);
    }

    /// RT-41: transferred locks stay in the previous owner's locksByOwner list; transfer back-and-forth
    /// duplicates the id. Only the current owner is credited, exactly once.
    function test_RT41_locksByOwnerQuirk_noDoubleCredit() public {
        uint256 id = _lock(alice, 100e18, 30 days);
        vm.prank(alice);
        locker.transferLockOwnership(id, bob);
        vm.prank(bob);
        locker.transferLockOwnership(id, alice);
        vm.prank(alice);
        locker.transferLockOwnership(id, bob);
        assertEq(locker.locksByOwner(alice).length, 2, "stale + duplicate entries");
        (uint256 a,) = adapter.eligibleForOwnerFromIndex(alice);
        (uint256 b, uint256[] memory bIds) = adapter.eligibleForOwnerFromIndex(bob);
        assertEq(a, 0, "previous owner gets nothing");
        assertEq(b, 100e18, "current owner counted once");
        assertEq(bIds.length, 1);
        uint256[] memory dup = new uint256[](3);
        (dup[0], dup[1], dup[2]) = (id, id, id);
        (address[] memory owners, uint256[] memory amts) = adapter.eligibleByOwner(dup);
        assertEq(owners.length, 1);
        assertEq(owners[0], bob);
        assertEq(amts[0], 100e18);
    }

    /// RT-42: eligibility ends exactly at unlockTime; HoodLock's withdraw opens exactly at unlockTime.
    /// There is no second at which a lock is both withdrawable and eligible.
    function test_RT42_withdrawAtExactlyUnlockTime() public {
        uint256 id = _lock(alice, 100e18, 10 days);
        (,,, uint256 unlockTime,) = locker.locks(id);
        vm.warp(unlockTime - 1);
        (, uint256 amt) = adapter.eligibleAmount(id);
        assertEq(amt, 100e18);
        vm.prank(alice);
        vm.expectRevert("still locked");
        locker.withdraw(id);
        vm.warp(unlockTime);
        (, amt) = adapter.eligibleAmount(id);
        assertEq(amt, 0, "ineligible from unlockTime");
        vm.prank(alice);
        locker.withdraw(id);
        // Transfer of a withdrawn lock (HoodLock allows it) never makes it eligible again.
        vm.prank(alice);
        locker.transferLockOwnership(id, bob);
        (address o, uint256 a2) = adapter.eligibleAmount(id);
        assertEq(o, bob);
        assertEq(a2, 0);
    }

    /// RT-43: extending an expired-but-not-withdrawn lock makes it eligible again only from the extend
    /// (prospective), and the adapter agrees with HoodLock state at every point.
    function test_RT43_extendAfterExpiry() public {
        uint256 id = _lock(alice, 100e18, 1 days);
        vm.warp(block.timestamp + 2 days);
        (, uint256 amt) = adapter.eligibleAmount(id);
        assertEq(amt, 0);
        vm.prank(alice);
        locker.extend(id, block.timestamp + 5 days);
        (, amt) = adapter.eligibleAmount(id);
        assertEq(amt, 100e18);
    }
}
