// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaXChainEndpoint} from "./OmegaXChainEndpoint.sol";
import {IArbInboxMessenger, IArbBridgeMessenger, IArbOutboxMessenger} from "./interfaces/IArbitrumMessaging.sol";

/// @title OmegaXChainEndpointL1 — the Omega cross-chain endpoint on the PARENT chain (Ethereum, for Robinhood Chain 4663).
/// @notice Transport = the rollup's own messaging, no third-party verifier (ADR-004 §4.1):
///           - outgoing (to Robinhood Chain): Inbox.createRetryableTicket(to = peer, l2CallValue = 0, data =
///             receiveMessage(...)). The caller pays the ticket: msg.value of a fill / cancel includes
///             maxSubmissionCost + gasLimit × maxFeePerGas (`transport` = abi.encode(maxSubmissionCost, gasLimit,
///             maxFeePerGas)). Excess fees are refunded to the caller (aliased by the Inbox if it is a contract). If
///             auto-redeem fails, anyone can redeem the ticket on Robinhood Chain within 7 days;
///           - incoming (from Robinhood Chain): an L2→L1 message executed at the Outbox arrives with msg.sender == the
///             rollup Bridge, and the active Outbox reports the child-chain sender. Only the peer endpoint is accepted.
contract OmegaXChainEndpointL1 is OmegaXChainEndpoint {
    /// Below this a retryable cannot run receiveMessage.
    uint256 public constant MIN_RETRYABLE_GAS = 100_000;

    IArbInboxMessenger public immutable INBOX;

    error BadTransport();

    constructor(EndpointConfig memory c, AssetLimit[] memory initial, IArbInboxMessenger inbox)
        OmegaXChainEndpoint(c, initial)
    {
        if (address(inbox).code.length == 0) revert InvalidConfig();
        INBOX = inbox;
    }

    function _fromPeer(address peer_) internal view override returns (bool) {
        address b = INBOX.bridge();
        if (msg.sender != b) return false;
        return IArbOutboxMessenger(IArbBridgeMessenger(b).activeOutbox()).l2ToL1Sender() == peer_;
    }

    function _messageValue(bytes calldata transport) internal pure override returns (uint256) {
        (uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas) = _gas(transport);
        return maxSubmissionCost + gasLimit * maxFeePerGas;
    }

    function _dispatch(address peer_, bytes memory data, bytes calldata transport, uint256 value) internal override {
        Gas memory g = _gasOf(transport);
        INBOX.createRetryableTicket{value: value}(
            peer_, 0, g.maxSubmissionCost, msg.sender, msg.sender, g.gasLimit, g.maxFeePerGas, data
        );
    }

    struct Gas {
        uint256 maxSubmissionCost;
        uint256 gasLimit;
        uint256 maxFeePerGas;
    }

    function _gasOf(bytes calldata transport) internal pure returns (Gas memory g) {
        (g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas) = _gas(transport);
    }

    /// @dev gasLimit / maxFeePerGas of 1 are the Inbox's "estimate only" magic values and are refused, as is a zero
    ///      submission cost.
    function _gas(bytes calldata transport) internal pure returns (uint256 s, uint256 g, uint256 f) {
        if (transport.length != 96) revert BadTransport();
        (s, g, f) = abi.decode(transport, (uint256, uint256, uint256));
        if (s == 0 || g < MIN_RETRYABLE_GAS || f <= 1) revert BadTransport();
    }
}
