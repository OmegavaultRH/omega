// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {AllocationSink} from "./lib/AllocationSink.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";

/// @title TeamTreasuryLedger — the 10% team/operations bucket.
/// @notice Holds ONLY what the router credits here. Withdrawals go only to the currently disclosed
///         destination; changing the destination is a public two-step process with a timelock of at
///         least MIN_DESTINATION_TIMELOCK. This contract has no reference to, and no way to move, the
///         buyback reserve, the reward distributor, the collector or any user funds.
contract TeamTreasuryLedger is AllocationSink, ReentrancyGuard {
    using AssetTransfer for address;

    bytes32 public constant TEAM_OPERATOR_ROLE = keccak256("TEAM_OPERATOR_ROLE");
    uint256 public constant MIN_DESTINATION_TIMELOCK = 2 days;

    uint256 public immutable DESTINATION_TIMELOCK;

    address public destination;
    bytes32 public destinationDisclosure; // hash of the public disclosure (entity, purpose, signer set)
    address public pendingDestination;
    bytes32 public pendingDisclosure;
    uint64 public pendingEta;

    mapping(address asset => uint256) public totalWithdrawn;

    event DestinationProposed(address indexed destination, bytes32 disclosure, uint64 eta);
    event DestinationProposalCancelled(address indexed destination);
    event DestinationActivated(address indexed destination, bytes32 disclosure);
    event TeamWithdrawal(address indexed asset, address indexed destination, uint256 amount, address operator);

    error TimelockTooShort(uint256 timelock);
    error NoPendingDestination();
    error TimelockNotElapsed(uint64 eta);
    error NoDestination();
    error ZeroAmount();
    error ExceedsBucket(uint256 requested, uint256 available);

    constructor(address admin, uint256 destinationTimelock) Roles(admin) {
        if (destinationTimelock < MIN_DESTINATION_TIMELOCK) revert TimelockTooShort(destinationTimelock);
        DESTINATION_TIMELOCK = destinationTimelock;
    }

    function proposeDestination(address dest, bytes32 disclosure) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (dest == address(0)) revert ZeroAddress();
        pendingDestination = dest;
        pendingDisclosure = disclosure;
        pendingEta = uint64(block.timestamp + DESTINATION_TIMELOCK);
        emit DestinationProposed(dest, disclosure, pendingEta);
    }

    function cancelDestination() external onlyRole(DEFAULT_ADMIN_ROLE) {
        address p = pendingDestination;
        if (p == address(0)) revert NoPendingDestination();
        delete pendingDestination;
        delete pendingDisclosure;
        delete pendingEta;
        emit DestinationProposalCancelled(p);
    }

    /// @notice Anyone may activate a proposal once its timelock has elapsed.
    function activateDestination() external {
        address p = pendingDestination;
        if (p == address(0)) revert NoPendingDestination();
        if (block.timestamp < pendingEta) revert TimelockNotElapsed(pendingEta);
        destination = p;
        destinationDisclosure = pendingDisclosure;
        delete pendingDestination;
        delete pendingDisclosure;
        delete pendingEta;
        emit DestinationActivated(p, destinationDisclosure);
    }

    function withdraw(address asset, uint256 amount) external onlyRole(TEAM_OPERATOR_ROLE) nonReentrant {
        address dest = destination;
        if (dest == address(0)) revert NoDestination();
        if (amount == 0) revert ZeroAmount();
        uint256 avail = accounted[asset];
        if (amount > avail) revert ExceedsBucket(amount, avail);
        _debit(asset, amount);
        totalWithdrawn[asset] += amount;
        emit TeamWithdrawal(asset, dest, amount, msg.sender);
        asset.send(dest, amount);
    }

    function _onCredit(address, uint256) internal override {}
}
