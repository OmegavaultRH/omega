// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../economics/lib/AssetTransfer.sol";
import {Economics} from "../economics/lib/Economics.sol";
import {IERC20Like} from "../economics/interfaces/IERC20Like.sol";
import {IFeeSink} from "../privacy/interfaces/IFeeSink.sol";
import {IArbInboxRetryable, IL1GatewayRouterOut, IWETHMin} from "./interfaces/IFeeWrapperExternals.sol";

/// @title OmegaL1FeeForwarder — ownerless Ethereum-side fee buffer. LOCAL PROTOTYPE, not reviewed, not deployed.
/// @notice Omega fees taken on Ethereum (official-bridge deposits, Across deposits from Ethereum) land here. The FeeCollector
///         lives on Robinhood Chain, so the only way value leaves this contract is a canonical-bridge transfer of its
///         WHOLE balance of an asset to `L2_FEE_SINK` (the OmegaFeeSink on 4663, which flushes into the FeeCollector and
///         the 40 / 50 / 10 split). Anyone may trigger it and pays the retryable gas with msg.value.
///           - `flushEth`: `Inbox.unsafeCreateRetryableTicket(to = L2_FEE_SINK, l2CallValue = balance, refunds =
///             L2_FEE_SINK)`. The sink address is an L2 address, so it is deliberately not aliased. Excess gas refunds
///             also go to the sink (the flusher pays the gas and gets nothing back).
///           - `flushToken`: standard-gateway tokens only, `L1GatewayRouter.outboundTransfer(token, L2_FEE_SINK, …)`.
///             If an L2 deposit ever bounces back, it returns to this contract and can be flushed again.
///           - `unwrapWeth`: WETH fees (the WETH gateway is not used) are unwrapped to ETH, then `flushEth`.
///         No owner, no admin, no sweep, no other destination.
contract OmegaL1FeeForwarder is IFeeSink, ReentrancyGuard {
    using AssetTransfer for address;

    /// @dev The ticket pays the 4663 OmegaFeeSink, whose receive() emits an event: 21,000 gas never auto-redeems.
    ///      100,000 leaves room for it (audit 2026-12-18, I-01). Gas on 4663 costs ~0.02 gwei, so this is cheap.
    uint256 public constant MIN_RETRYABLE_GAS = 100_000;

    IArbInboxRetryable public immutable INBOX;
    IL1GatewayRouterOut public immutable GATEWAY_ROUTER;
    address public immutable STANDARD_GATEWAY;
    address public immutable WETH;
    /// The OmegaFeeSink on the child chain (an L2 address).
    address public immutable L2_FEE_SINK;

    event FeesReceived(address indexed asset, uint256 amount, address indexed from);
    event Forwarded(address indexed asset, uint256 amount, address indexed l2FeeSink, uint256 ticketId);

    error ZeroAddress();
    error InvalidConfig();
    error NothingToFlush();
    error NativeMismatch();
    error BadRetryableGas();
    error GatewayNotSupported(address token, address gateway);

    constructor(
        IArbInboxRetryable inbox,
        IL1GatewayRouterOut gatewayRouter,
        address standardGateway,
        address weth,
        address l2FeeSink
    ) {
        if (l2FeeSink == address(0)) revert ZeroAddress();
        if (address(inbox).code.length == 0) revert InvalidConfig();
        if (address(gatewayRouter) != address(0) && (address(gatewayRouter).code.length == 0 || standardGateway.code.length == 0)) {
            revert InvalidConfig();
        }
        if (weth != address(0) && weth.code.length == 0) revert InvalidConfig();
        INBOX = inbox;
        GATEWAY_ROUTER = gatewayRouter;
        STANDARD_GATEWAY = standardGateway;
        WETH = weth;
        L2_FEE_SINK = l2FeeSink;
    }

    receive() external payable {
        emit FeesReceived(Economics.NATIVE, msg.value, msg.sender);
    }

    /// @inheritdoc IFeeSink
    function receivePoolFees(address asset, uint256 amount) external payable {
        bool native = asset == address(0) || asset == Economics.NATIVE;
        if (native ? msg.value != amount : msg.value != 0) revert NativeMismatch();
        emit FeesReceived(native ? Economics.NATIVE : asset, amount, msg.sender);
    }

    /// @notice Bridge this contract's whole ETH balance (excluding msg.value, which pays the ticket) to L2_FEE_SINK.
    function flushEth(uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas)
        external
        payable
        nonReentrant
        returns (uint256 ticketId)
    {
        uint256 gasValue = _gasValue(maxSubmissionCost, gasLimit, maxFeePerGas);
        if (msg.value != gasValue) revert NativeMismatch();
        uint256 amount = address(this).balance - msg.value;
        if (amount == 0) revert NothingToFlush();
        ticketId = INBOX.unsafeCreateRetryableTicket{value: amount + gasValue}(
            L2_FEE_SINK, amount, maxSubmissionCost, L2_FEE_SINK, L2_FEE_SINK, gasLimit, maxFeePerGas, ""
        );
        emit Forwarded(Economics.NATIVE, amount, L2_FEE_SINK, ticketId);
    }

    /// @notice Bridge this contract's whole balance of a standard-gateway `token` to L2_FEE_SINK.
    function flushToken(address token, uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas)
        external
        payable
        nonReentrant
    {
        IL1GatewayRouterOut r = GATEWAY_ROUTER;
        if (address(r) == address(0)) revert InvalidConfig();
        address gateway = r.getGateway(token);
        if (gateway != STANDARD_GATEWAY) revert GatewayNotSupported(token, gateway);
        uint256 gasValue = _gasValue(maxSubmissionCost, gasLimit, maxFeePerGas);
        if (msg.value != gasValue) revert NativeMismatch();
        uint256 amount = IERC20Like(token).balanceOf(address(this));
        if (amount == 0) revert NothingToFlush();
        token.safeApprove(gateway, amount);
        r.outboundTransfer{value: gasValue}(
            token, L2_FEE_SINK, amount, gasLimit, maxFeePerGas, abi.encode(maxSubmissionCost, bytes(""))
        );
        token.safeApprove(gateway, 0);
        emit Forwarded(token, amount, L2_FEE_SINK, 0);
    }

    /// @notice Turn the whole WETH balance into ETH (then call flushEth). Anyone.
    function unwrapWeth() external nonReentrant {
        if (WETH == address(0)) revert InvalidConfig();
        uint256 amount = IERC20Like(WETH).balanceOf(address(this));
        if (amount == 0) revert NothingToFlush();
        IWETHMin(WETH).withdraw(amount);
    }

    function _gasValue(uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas) internal pure returns (uint256) {
        if (gasLimit < MIN_RETRYABLE_GAS || maxFeePerGas <= 1 || maxSubmissionCost == 0) revert BadRetryableGas();
        return maxSubmissionCost + gasLimit * maxFeePerGas;
    }
}
