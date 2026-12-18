// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {TeamTreasuryLedger} from "../../src/economics/TeamTreasuryLedger.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";

contract TeamTreasuryLedgerTest is EconomicsFixture {
    function _activate(address dest) internal {
        vm.prank(admin);
        team.proposeDestination(dest, keccak256("disclosure v1"));
        vm.warp(block.timestamp + TEAM_TIMELOCK);
        team.activateDestination();
    }

    function test_constructor_minTimelock() public {
        vm.expectRevert(abi.encodeWithSelector(TeamTreasuryLedger.TimelockTooShort.selector, 1 days));
        new TeamTreasuryLedger(admin, 1 days);
    }

    function test_destination_timelockFlow() public {
        vm.expectEmit(address(team));
        emit TeamTreasuryLedger.DestinationProposed(teamWallet, keccak256("d"), uint64(block.timestamp + TEAM_TIMELOCK));
        vm.prank(admin);
        team.proposeDestination(teamWallet, keccak256("d"));
        uint64 eta = team.pendingEta();
        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(TeamTreasuryLedger.TimelockNotElapsed.selector, eta));
        team.activateDestination();
        vm.warp(eta);
        vm.prank(stranger); // anyone may activate after the delay
        team.activateDestination();
        assertEq(team.destination(), teamWallet);
        assertEq(team.destinationDisclosure(), keccak256("d"));
        assertEq(team.pendingDestination(), address(0));
    }

    function test_destination_cancelAndErrors() public {
        vm.startPrank(admin);
        vm.expectRevert(TeamTreasuryLedger.NoPendingDestination.selector);
        team.cancelDestination();
        vm.expectRevert(Roles.ZeroAddress.selector);
        team.proposeDestination(address(0), bytes32(0));
        team.proposeDestination(teamWallet, bytes32(0));
        team.cancelDestination();
        vm.stopPrank();
        vm.expectRevert(TeamTreasuryLedger.NoPendingDestination.selector);
        team.activateDestination();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        vm.prank(stranger);
        team.proposeDestination(stranger, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), stranger));
        vm.prank(stranger);
        team.cancelDestination();
    }

    function test_withdraw_toDisclosedDestinationOnly() public {
        _collectAndSettle(address(usdc), 1_000_000);
        _activate(teamWallet);
        vm.expectEmit(address(team));
        emit TeamTreasuryLedger.TeamWithdrawal(address(usdc), teamWallet, 60_000, teamOperator);
        vm.prank(teamOperator);
        team.withdraw(address(usdc), 60_000);
        assertEq(usdc.balanceOf(teamWallet), 60_000);
        assertEq(team.accounted(address(usdc)), 40_000);
        assertEq(team.totalWithdrawn(address(usdc)), 60_000);
    }

    function test_withdraw_native() public {
        _collectAndSettle(NATIVE, 10 ether);
        _activate(teamWallet);
        vm.prank(teamOperator);
        team.withdraw(NATIVE, 1 ether);
        assertEq(teamWallet.balance, 1 ether);
    }

    function test_withdraw_reverts() public {
        _collectAndSettle(address(usdc), 1_000);
        vm.expectRevert(TeamTreasuryLedger.NoDestination.selector);
        vm.prank(teamOperator);
        team.withdraw(address(usdc), 1);
        _activate(teamWallet);
        vm.startPrank(teamOperator);
        vm.expectRevert(TeamTreasuryLedger.ZeroAmount.selector);
        team.withdraw(address(usdc), 0);
        vm.expectRevert(abi.encodeWithSelector(TeamTreasuryLedger.ExceedsBucket.selector, 101, 100));
        team.withdraw(address(usdc), 101);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, team.TEAM_OPERATOR_ROLE(), admin));
        vm.prank(admin);
        team.withdraw(address(usdc), 1);
    }

    function test_teamCannotTouchOtherBuckets() public {
        _collectAndSettle(address(usdc), 1_000_000);
        vm.expectRevert(BuybackReserve.NotExecutor.selector);
        vm.prank(teamOperator);
        reserve.release(address(usdc), 1);
        vm.expectRevert(BuybackReserve.NotExecutor.selector);
        vm.prank(address(team));
        reserve.release(address(usdc), 1);
        // Donations to the team contract are not accounted and cannot be withdrawn.
        usdc.mint(address(team), 5_000_000);
        _activate(teamWallet);
        vm.expectRevert(abi.encodeWithSelector(TeamTreasuryLedger.ExceedsBucket.selector, 100_001, 100_000));
        vm.prank(teamOperator);
        team.withdraw(address(usdc), 100_001);
    }
}
