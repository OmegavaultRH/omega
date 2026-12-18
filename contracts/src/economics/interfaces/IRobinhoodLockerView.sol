// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Read-only subset of the deployed HoodLock `RobinhoodLocker` ABI
///         (0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f on chain 4663). Omega never writes to it.
interface IRobinhoodLockerView {
    function locks(uint256 id)
        external
        view
        returns (address owner, address token, uint256 amount, uint256 unlockTime, bool withdrawn);
    function locksByOwner(address owner) external view returns (uint256[] memory);
    function locksByToken(address token) external view returns (uint256[] memory);
    function nextLockId() external view returns (uint256);
}
