// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IRobinhoodLockerView} from "./interfaces/IRobinhoodLockerView.sol";

/// @title HoodLockEligibilityAdapter — read-only view over the deployed HoodLock RobinhoodLocker.
/// @notice A lock is ELIGIBLE at the current block iff, reading `locks(id)` directly:
///             token == OMEGA  &&  !withdrawn  &&  unlockTime > block.timestamp  &&  owner != 0
///         and its eligible amount is `amount`, credited to the CURRENT `owner`.
///
///         Quirk: RobinhoodLocker.locksByOwner(a) is append-only. transferLockOwnership pushes the id to
///         the new owner's list but never removes it from the previous owner's list, and withdrawn
///         locks also stay listed. A lock can appear in several owners' lists (and twice in one list if
///         transferred away and back). This adapter therefore never trusts locksByOwner alone: every id
///         is re-checked against locks(id).owner and duplicates are counted once.
///
///         This contract only answers "eligible right now". It has no historical balance capability
///         (HoodLock has none either). Time-weighted epoch eligibility is computed OFFCHAIN by the
///         rewards service by event reconstruction:
///           1. Index from the locker's deployment block: Locked(id, owner, token, amount, unlockTime),
///              Withdrawn(id, owner, amount), Extended(id, newUnlockTime),
///              LockOwnershipTransferred(id, from, to). Keep only ids whose Locked.token == OMEGA.
///           2. For each id build piecewise-constant intervals of (owner, amount) with eligibility
///              ending at min(unlockTime_current, withdrawal time). Extended moves unlockTime later from
///              the event's block timestamp onward only (prospective; never retroactive).
///           3. Weight(account, epoch) = Σ over intervals clipped to [epochStart, epochEnd) of
///              amount × seconds while owner == account and the lock is eligible.
///           4. Only use blocks at or below the finality depth stated in docs/reward-policy.md; re-run
///              from the last finalized checkpoint on reorg.
///           5. Cross-check the end-of-epoch state against this adapter's `eligibleByOwner` at the
///              epoch-boundary block, and publish the full input set, code version and outputs with the
///              root (snapshotHash in RewardDistributor).
contract HoodLockEligibilityAdapter {
    IRobinhoodLockerView public immutable LOCKER;
    address public immutable OMEGA;

    error ZeroAddress();

    constructor(IRobinhoodLockerView locker, address omega) {
        if (address(locker) == address(0) || omega == address(0)) revert ZeroAddress();
        LOCKER = locker;
        OMEGA = omega;
    }

    /// @notice Current owner and eligible amount of a single lock (amount 0 if ineligible).
    function eligibleAmount(uint256 lockId) public view returns (address owner, uint256 amount) {
        (address o, address token, uint256 amt, uint256 unlockTime, bool withdrawn) = LOCKER.locks(lockId);
        owner = o;
        if (o != address(0) && token == OMEGA && !withdrawn && unlockTime > block.timestamp) amount = amt;
    }

    /// @notice Aggregate eligible amounts per CURRENT owner for a list of lock ids. Duplicate ids are
    ///         counted once. Owners with zero eligible amount are omitted.
    function eligibleByOwner(uint256[] calldata lockIds)
        external
        view
        returns (address[] memory owners, uint256[] memory amounts)
    {
        uint256 n = lockIds.length;
        owners = new address[](n);
        amounts = new uint256[](n);
        uint256 count;
        for (uint256 i = 0; i < n; ++i) {
            if (_seenBefore(lockIds, i)) continue;
            (address o, uint256 a) = eligibleAmount(lockIds[i]);
            if (a == 0) continue;
            uint256 j = 0;
            while (j < count && owners[j] != o) ++j;
            if (j == count) {
                owners[count] = o;
                ++count;
            }
            amounts[j] += a;
        }
        assembly ("memory-safe") {
            mstore(owners, count)
            mstore(amounts, count)
        }
    }

    /// @notice Eligible amount for `owner` among `lockIds` (checks current ownership; dedupes ids).
    function eligibleForOwner(address owner, uint256[] calldata lockIds) external view returns (uint256 total) {
        for (uint256 i = 0; i < lockIds.length; ++i) {
            if (_seenBefore(lockIds, i)) continue;
            (address o, uint256 a) = eligibleAmount(lockIds[i]);
            if (o == owner) total += a;
        }
    }

    /// @notice Eligible amount for `owner` discovered via locksByOwner, filtered for the not-pruned quirk.
    ///         Gas grows with the owner's historical list length; intended for eth_call use.
    function eligibleForOwnerFromIndex(address owner) external view returns (uint256 total, uint256[] memory ids) {
        uint256[] memory listed = LOCKER.locksByOwner(owner);
        ids = new uint256[](listed.length);
        uint256 count;
        for (uint256 i = 0; i < listed.length; ++i) {
            bool dup;
            for (uint256 k = 0; k < i; ++k) {
                if (listed[k] == listed[i]) {
                    dup = true;
                    break;
                }
            }
            if (dup) continue;
            (address o, uint256 a) = eligibleAmount(listed[i]);
            if (o != owner || a == 0) continue;
            ids[count++] = listed[i];
            total += a;
        }
        assembly ("memory-safe") {
            mstore(ids, count)
        }
    }

    function _seenBefore(uint256[] calldata ids, uint256 i) private pure returns (bool) {
        for (uint256 k = 0; k < i; ++k) {
            if (ids[k] == ids[i]) return true;
        }
        return false;
    }
}
