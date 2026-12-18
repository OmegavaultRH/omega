// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The external contracts the Omega fee wrappers call, reduced to the functions they use. Every one was
///         checked read-only against the live deployments (4663 / Ethereum) before use: see docs/economics/fees.md §8
///         and the fork tests in test/fork/FeeWrappersFork.t.sol.

/// @notice Across SpokePool (V3 deposit with address-typed fields). Funds are pulled from msg.sender; `depositor` is the
///         account that is refunded on the origin chain if nobody fills, and that may speed the deposit up.
interface IAcrossSpokePoolV3 {
    function depositV3(
        address depositor,
        address recipient,
        address inputToken,
        address outputToken,
        uint256 inputAmount,
        uint256 outputAmount,
        uint256 destinationChainId,
        address exclusiveRelayer,
        uint32 quoteTimestamp,
        uint32 fillDeadline,
        uint32 exclusivityDeadline,
        bytes calldata message
    ) external payable;

    function wrappedNativeToken() external view returns (address);
}

/// @notice ArbSys precompile (0x64) on an Arbitrum Orbit chain.
interface IArbSysWithdraw {
    function withdrawEth(address destination) external payable returns (uint256);
}

/// @notice Child-chain L2GatewayRouter of the canonical token bridge.
interface IL2GatewayRouterOut {
    function outboundTransfer(address l1Token, address to, uint256 amount, bytes calldata data)
        external
        payable
        returns (bytes memory);
    function calculateL2TokenAddress(address l1Token) external view returns (address);
    function getGateway(address l1Token) external view returns (address);
}

/// @notice Parent-chain (Ethereum) delayed Inbox of the rollup.
interface IArbInboxRetryable {
    /// Refund addresses are used as given (not aliased). Used with L2 addresses on purpose: see OmegaL1BridgeFeeWrapper.
    function unsafeCreateRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256 maxSubmissionCost,
        address excessFeeRefundAddress,
        address callValueRefundAddress,
        uint256 gasLimit,
        uint256 maxFeePerGas,
        bytes calldata data
    ) external payable returns (uint256);

    function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) external view returns (uint256);
}

/// @notice Parent-chain (Ethereum) L1GatewayRouter of the canonical token bridge.
interface IL1GatewayRouterOut {
    function outboundTransfer(
        address token,
        address to,
        uint256 amount,
        uint256 maxGas,
        uint256 gasPriceBid,
        bytes calldata data
    ) external payable returns (bytes memory);
    function getGateway(address token) external view returns (address);
}

/// @notice ERC-5564 singleton announcer (0x55649E01B5Df198D18D95b5cc5051630cfD45564). `caller` in the event is
///         msg.sender of `announce`.
interface IERC5564AnnouncerMin {
    function announce(uint256 schemeId, address stealthAddress, bytes calldata ephemeralPubKey, bytes calldata metadata)
        external;
}

interface IWETHMin {
    function withdraw(uint256 amount) external;
}
