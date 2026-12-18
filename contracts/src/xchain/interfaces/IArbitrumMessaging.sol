// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The canonical Arbitrum (Nitro) messaging contracts the Omega cross-chain endpoints use, reduced to the
///         functions they call. Addresses for Robinhood Chain (4663) and its parent chain (Ethereum) are in
///         packages/chain/src/canonicalBridge.ts (verified read-only; docs/research/canonical-bridge-addresses.md).

/// @notice ArbSys precompile (0x64) on the child chain. `sendTxToL1` creates an L2→L1 message that anyone can execute at
///         the parent chain's Outbox once its assertion is confirmed (after the challenge period).
interface IArbSysMessenger {
    function sendTxToL1(address destination, bytes calldata data) external payable returns (uint256);
}

/// @notice Delayed Inbox on the parent chain. `createRetryableTicket` delivers `data` to `to` on the child chain, sent
///         from the ALIASED address of the caller (msg.sender + 0x1111…1111). Refund addresses that have code on the
///         parent chain are aliased by the Inbox.
interface IArbInboxMessenger {
    function createRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256 maxSubmissionCost,
        address excessFeeRefundAddress,
        address callValueRefundAddress,
        uint256 gasLimit,
        uint256 maxFeePerGas,
        bytes calldata data
    ) external payable returns (uint256);

    function bridge() external view returns (address);
}

/// @notice The rollup Bridge on the parent chain: an executed L2→L1 message arrives with msg.sender == Bridge.
interface IArbBridgeMessenger {
    function activeOutbox() external view returns (address);
}

/// @notice The Outbox currently executing an L2→L1 message: `l2ToL1Sender()` is that message's child-chain sender.
interface IArbOutboxMessenger {
    function l2ToL1Sender() external view returns (address);
}
