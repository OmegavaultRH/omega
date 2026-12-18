// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Economics — the fixed 40/50/10 constitution and shared sentinels.
/// @notice These are compile-time constants. No contract in this package has a setter for them and
///         no contract is upgradeable, so the split cannot be changed without deploying new code.
library Economics {
    uint256 internal constant BPS_DENOMINATOR = 10_000;
    /// @dev 40% — HoodLock: $LOCK buy-and-burn only.
    uint256 internal constant BUYBACK_BPS = 4_000;
    /// @dev 50% — eligible $OMEGA lockers on HoodLock (weekly epochs).
    uint256 internal constant REWARDS_BPS = 5_000;
    /// @dev 10% — team and operations.
    uint256 internal constant TEAM_BPS = 1_000;

    /// @dev Sentinel used for the chain's native asset (ETH on Robinhood Chain).
    address internal constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    /// @dev Conventional irrecoverable address. A transfer here is NOT a supply reduction.
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
}
