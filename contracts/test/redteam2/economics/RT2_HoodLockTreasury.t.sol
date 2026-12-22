// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RobinhoodLocker} from "../../../src/mocks/RobinhoodLocker.sol";
import {HoodLockEligibilityAdapter} from "../../../src/economics/HoodLockEligibilityAdapter.sol";
import {IRobinhoodLockerView} from "../../../src/economics/interfaces/IRobinhoodLockerView.sol";
import {TeamTreasuryLedger} from "../../../src/economics/TeamTreasuryLedger.sol";
import {TestOMEGA} from "../../../src/mocks/TestOMEGA.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

/// Red-team round 2 (2026-12-15): HoodLock eligibility gaming and the team-destination timelock.
contract RT2HoodLockTreasuryTest is Test {
    address internal constant HOODLOCK_4663 = 0xD0f7d8c6e9f6D80c297bEbe4F7fD1B9C8125C32F;

    RobinhoodLocker internal locker;
    HoodLockEligibilityAdapter internal adapter;
    TestOMEGA internal omega;
    address internal attacker = makeAddr("attacker");
    address internal honest = makeAddr("honest");

    function setUp() public {
        vm.warp(1_800_000_000);
        locker = new RobinhoodLocker(0.005 ether, makeAddr("hoodFees"));
        omega = new TestOMEGA();
        adapter = new HoodLockEligibilityAdapter(IRobinhoodLockerView(address(locker)), address(omega));
        vm.deal(attacker, 10 ether);
        vm.deal(honest, 10 ether);
    }

    function _lock(address who, uint256 amount, uint256 duration) internal returns (uint256 id) {
        MockERC20(address(omega)).mint(who, amount);
        vm.startPrank(who);
        omega.approve(address(locker), amount);
        id = locker.lock{value: 0.005 ether}(address(omega), amount, block.timestamp + duration);
        vm.stopPrank();
    }

    /// The local RobinhoodLocker is the deployed HoodLock: identical runtime bytecode except the CBOR metadata hash.
    /// Opt-in fork check (OMEGA_FORK=1), read-only.
    function test_RT2E_realHoodLockBytecodeEqualsLocalCopy() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        bytes memory local = type(RobinhoodLocker).runtimeCode;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        bytes memory real = HOODLOCK_4663.code;
        assertEq(real.length, local.length, "length");
        uint256 meta = (uint256(uint8(local[local.length - 2])) << 8 | uint8(local[local.length - 1])) + 2;
        for (uint256 i = 0; i < local.length - meta; ++i) {
            if (real[i] != local[i]) revert(string.concat("byte differs at ", vm.toString(i)));
        }
    }

    /// Flash-lock: a flash-loaned $OMEGA lock cannot be undone in the same block (withdraw needs unlockTime <= now
    /// and unlockTime > now at lock time), so the position must be carried at least one block and its time-weighted
    /// eligibility is amount × (seconds actually locked). A 1-second lock is eligible for exactly that second.
    function test_RT2E_flashLockCannotUnwindInSameBlock() public {
        uint256 id = _lock(attacker, 1e24, 1);
        (, uint256 a) = adapter.eligibleAmount(id);
        assertEq(a, 1e24);
        vm.prank(attacker);
        vm.expectRevert(bytes("still locked"));
        locker.withdraw(id);
        vm.warp(block.timestamp + 1);
        (, a) = adapter.eligibleAmount(id);
        assertEq(a, 0, "ineligible from unlockTime on");
        vm.prank(attacker);
        locker.withdraw(id);
    }

    /// Lock splitting and ownership hops do not create weight: the adapter credits each id once, to its CURRENT
    /// owner, and the sum over N split locks equals one lock of the same total.
    function test_RT2E_lockSplitAndTransferHopsDoNotInflate() public {
        uint256[] memory ids = new uint256[](6);
        for (uint256 i = 0; i < 5; ++i) ids[i] = _lock(attacker, 2e23, 30 days);
        // hop lock 0 attacker -> honest -> back is impossible (honest owns it now); hop to a sybil and list it twice
        address sybil = makeAddr("sybil");
        vm.prank(attacker);
        locker.transferLockOwnership(ids[0], sybil);
        ids[5] = ids[0];
        (address[] memory owners, uint256[] memory amounts) = adapter.eligibleByOwner(ids);
        uint256 total;
        for (uint256 i = 0; i < owners.length; ++i) total += amounts[i];
        assertEq(total, 1e24, "split total equals one lock");
        assertEq(adapter.eligibleForOwner(attacker, ids), 8e23);
        assertEq(adapter.eligibleForOwner(sybil, ids), 2e23);
        // attacker's index still lists the transferred id (HoodLock quirk) but it is not counted for them
        (uint256 viaIndex,) = adapter.eligibleForOwnerFromIndex(attacker);
        assertEq(viaIndex, 8e23);
    }

    /// RT2-E-03 (Info), team ledger variant: a destination proposal has no expiry. If the admin forgets to cancel a
    /// proposal it no longer wants, anyone can activate it at any later time.
    function test_RT2E03_teamDestinationProposalNeverExpires() public {
        address adminA = makeAddr("teamAdmin");
        TeamTreasuryLedger t = new TeamTreasuryLedger(adminA, 7 days);
        address abandoned = makeAddr("abandonedSafe");
        vm.prank(adminA);
        t.proposeDestination(abandoned, keccak256("old plan"));
        vm.warp(block.timestamp + 2 * 365 days);
        vm.prank(attacker);
        t.activateDestination();
        assertEq(t.destination(), abandoned);
    }
}
