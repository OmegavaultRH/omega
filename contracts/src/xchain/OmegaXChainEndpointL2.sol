// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaXChainEndpoint} from "./OmegaXChainEndpoint.sol";
import {IArbSysMessenger} from "./interfaces/IArbitrumMessaging.sol";

/// @title OmegaXChainEndpointL2 — the Omega cross-chain endpoint on the CHILD chain (Robinhood Chain 4663).
/// @notice Transport = the rollup's own messaging, no third-party verifier (ADR-004 §4.1):
///           - outgoing (to Ethereum): ArbSys(0x64).sendTxToL1(peer, receiveMessage(...)). The message can be executed
///             by anyone at the parent chain's Outbox after the challenge period (~6.4 days on 4663). Free here;
///             `transport` must be empty and a fill / cancel sends no extra ETH;
///           - incoming (from Ethereum): a retryable ticket created by the peer endpoint arrives from the peer's
///             ALIASED address (peer + 0x1111000000000000000000000000000000001111). Only that sender is accepted.
contract OmegaXChainEndpointL2 is OmegaXChainEndpoint {
    address public constant ARBSYS = address(0x64);
    uint160 internal constant ALIAS_OFFSET = uint160(0x1111000000000000000000000000000000001111);

    error BadTransport();

    constructor(EndpointConfig memory c, AssetLimit[] memory initial) OmegaXChainEndpoint(c, initial) {}

    /// @notice The address a parent-chain contract appears as on this chain (Arbitrum address aliasing).
    function aliasOf(address l1) public pure returns (address) {
        unchecked {
            return address(uint160(l1) + ALIAS_OFFSET);
        }
    }

    function _fromPeer(address peer_) internal view override returns (bool) {
        return msg.sender == aliasOf(peer_);
    }

    function _messageValue(bytes calldata transport) internal pure override returns (uint256) {
        if (transport.length != 0) revert BadTransport();
        return 0;
    }

    function _dispatch(address peer_, bytes memory data, bytes calldata, uint256) internal override {
        IArbSysMessenger(ARBSYS).sendTxToL1(peer_, data);
    }
}
