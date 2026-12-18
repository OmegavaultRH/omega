// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title XChain — intent and message identifiers of Omega's own cross-chain transfers (docs/adr/ADR-004-cross-chain.md).
/// @notice Both ids are domain separated by BOTH chain ids and BOTH endpoint addresses, so an intent or a message can
///         never be replayed on a fork, between testnet and mainnet, or against a redeployed endpoint (ADR-004 §6).
///         The TypeScript client (packages/chain/src/xchain.ts) computes the same ids; shared vectors in
///         test/xchain/XChainIds.t.sol and packages/chain/src/xchain.test.ts keep them equal.
library XChain {
    /// keccak256("OMEGA_XCHAIN_INTENT_V0")
    bytes32 internal constant INTENT_DOMAIN = keccak256("OMEGA_XCHAIN_INTENT_V0");
    /// keccak256("OMEGA_XCHAIN_V0") — the message id tag of ADR-004 §6.
    bytes32 internal constant MESSAGE_DOMAIN = keccak256("OMEGA_XCHAIN_V0");

    /// Destination → source: the intent was filled on the destination; repay `repayTo` on the source.
    uint8 internal constant MSG_FILLED = 1;
    /// Destination → source: the fill deadline passed without a fill; refund the depositor on the source.
    uint8 internal constant MSG_CANCELLED = 2;

    /// @notice One transfer request, fixed when the user opens it on the source chain. Every field is part of the id.
    ///         Native ETH is address(0) in `inputAsset` / `outputAsset`.
    struct Intent {
        uint256 srcChainId;
        address srcEndpoint;
        uint256 dstChainId;
        address dstEndpoint;
        uint256 nonce; // the source endpoint's intake counter (strictly increasing)
        address depositor; // pays on the source; refunded there if nobody fills
        address inputAsset; // on the source
        uint256 inputAmount; // escrowed for the filler (net of the Omega fee)
        uint256 feeAmount; // Omega fee, escrowed too; paid to the fee sink only when the transfer is filled
        address outputAsset; // on the destination
        uint256 outputAmount; // exactly what the recipient must receive on the destination
        address recipient; // on the destination
        uint64 fillDeadline; // last destination timestamp at which a fill is accepted
    }

    function intentId(Intent memory it) internal pure returns (bytes32) {
        return keccak256(abi.encode(INTENT_DOMAIN, it));
    }

    /// @dev ADR-004 §6: keccak256(tag, srcChainId, srcContract, dstChainId, dstContract, srcNonce, payloadHash).
    function messageId(
        uint256 srcChainId,
        address srcContract,
        uint256 dstChainId,
        address dstContract,
        uint256 srcNonce,
        bytes32 payloadHash
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(MESSAGE_DOMAIN, srcChainId, srcContract, dstChainId, dstContract, srcNonce, payloadHash));
    }
}
