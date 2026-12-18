// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaFeeWrapperBase} from "./OmegaFeeWrapperBase.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IArbInboxRetryable, IL1GatewayRouterOut} from "./interfaces/IFeeWrapperExternals.sol";

/// @title OmegaL1BridgeFeeWrapper — official bridge Ethereum → Robinhood Chain with the Omega fee (product
///        BRIDGE_OFFICIAL in the ETHEREUM fee table). LOCAL PROTOTYPE, not reviewed, not deployed. Lives on Ethereum.
/// @notice Address-aliasing pitfalls, and how this contract avoids them:
///           - `Inbox.depositEth()` credits msg.sender's address on L2 — for a contract, its ALIAS. A wrapper calling it
///             would strand the user's ETH at the wrapper's alias. So ETH goes through a retryable ticket instead:
///             `Inbox.unsafeCreateRetryableTicket(to = l2Recipient, l2CallValue = net, …, excessFeeRefundAddress =
///             l2Recipient, callValueRefundAddress = l2Recipient, gasLimit, maxFeePerGas, data = "")`. The ETH lands at
///             `l2Recipient` when the ticket is redeemed (auto-redeem normally; anyone may redeem within its lifetime);
///             if it expires unredeemed the call value goes to `callValueRefundAddress` = `l2Recipient`.
///             The "unsafe" entry point only skips the Inbox's L1-contract aliasing of the two refund addresses. Here
///             they are deliberately the user's L2 address, which must NOT be aliased (the safe variant would alias
///             them whenever the same address has code on Ethereum, e.g. a smart wallet, and send refunds to an alias
///             nobody controls). The value sent is exactly `l2CallValue + maxSubmissionCost + gasLimit × maxFeePerGas`,
///             so the ticket is always fully funded (the check the safe variant adds) and nothing stays at the
///             wrapper's alias.
///           - ERC-20: `L1GatewayRouter.outboundTransfer(token, to = l2Recipient, …)`. The L2 mint goes to `to`, excess
///             gas refunds go to `to`. Only tokens routed to the STANDARD ERC-20 gateway are accepted: their L2 token is
///             created deterministically, so the deposit cannot bounce back to the L1 sender (this wrapper). The WETH
///             gateway (it sends call value whose expiry refund would go to the wrapper's alias) and custom gateways
///             (an unregistered L2 token bounces back to the L1 sender) are refused; the app uses the direct deposit
///             for those, with the Omega fee as a separate transfer in the same wallet batch (docs/economics/fees.md).
///         The fee goes to FEE_SINK (OmegaL1FeeForwarder), which anyone can flush to the Omega fee sink on 4663.
contract OmegaL1BridgeFeeWrapper is OmegaFeeWrapperBase {
    bytes32 public constant FEE_PRODUCT = keccak256("BRIDGE_OFFICIAL");
    /// Below this an ETH-to-EOA retryable cannot be auto-redeemed.
    uint256 public constant MIN_RETRYABLE_GAS = 21_000;

    IArbInboxRetryable public immutable INBOX;
    /// L1GatewayRouter, or address(0) for ETH only.
    IL1GatewayRouterOut public immutable GATEWAY_ROUTER;
    /// The standard ERC-20 gateway (L1ERC20Gateway); the only gateway ERC-20 deposits may route through.
    address public immutable STANDARD_GATEWAY;

    struct RetryableGas {
        uint256 maxSubmissionCost;
        uint256 gasLimit;
        uint256 maxFeePerGas;
    }

    event CanonicalDepositViaOmega(
        address indexed from, address indexed l2Recipient, address indexed l1Token, uint256 grossAmount, uint256 bridgedAmount, uint256 ticketId
    );

    error BadRetryableGas();
    error Erc20Disabled();
    error GatewayNotSupported(address token, address gateway);

    constructor(
        IOmegaFeeConfig feeConfig,
        address feeSink,
        IArbInboxRetryable inbox,
        IL1GatewayRouterOut gatewayRouter,
        address standardGateway
    ) OmegaFeeWrapperBase(feeConfig, feeSink) {
        if (address(inbox).code.length == 0) revert InvalidConfig();
        if (address(gatewayRouter) == address(0) ? standardGateway != address(0) : (address(gatewayRouter).code.length == 0 || standardGateway.code.length == 0)) {
            revert InvalidConfig();
        }
        INBOX = inbox;
        GATEWAY_ROUTER = gatewayRouter;
        STANDARD_GATEWAY = standardGateway;
    }

    function quoteFee(uint256 amount) external view returns (uint256 fee, uint16 bps, uint256 net) {
        (fee, bps) = _quote(FEE_PRODUCT, amount);
        net = amount - fee;
    }

    /// @notice ETH to `l2Recipient` on the child chain. msg.value = amount + maxSubmissionCost + gasLimit × maxFeePerGas.
    /// @param amount gross ETH to bridge (the Omega fee is taken from it; the retryable gas is NOT charged a fee).
    function depositEth(address l2Recipient, uint256 amount, RetryableGas calldata g, uint16 maxFeeBps, uint64 deadline)
        external
        payable
        nonReentrant
        returns (uint256 ticketId)
    {
        _checkDeadline(deadline);
        if (l2Recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 gasValue = _gasValue(g);
        if (msg.value != amount + gasValue) revert NativeValueMismatch(amount + gasValue, msg.value);
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        uint256 before_ = _before(NATIVE);
        uint256 net = amount - _takeFee(FEE_PRODUCT, NATIVE, amount, bps);
        if (net == 0) revert ZeroAmount();
        ticketId = _ethTicket(l2Recipient, net, g, gasValue);
        _assertUnchanged(NATIVE, before_);
        emit CanonicalDepositViaOmega(msg.sender, l2Recipient, address(0), amount, net, ticketId);
    }

    /// @notice ERC-20 (standard gateway only) to `l2Recipient`. msg.value = maxSubmissionCost + gasLimit × maxFeePerGas.
    function depositErc20(
        address l1Token,
        uint256 amount,
        address l2Recipient,
        RetryableGas calldata g,
        uint16 maxFeeBps,
        uint64 deadline
    ) external payable nonReentrant returns (uint256 net) {
        _checkDeadline(deadline);
        if (address(GATEWAY_ROUTER) == address(0)) revert Erc20Disabled();
        if (l2Recipient == address(0) || l1Token == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        address gateway = GATEWAY_ROUTER.getGateway(l1Token);
        if (gateway != STANDARD_GATEWAY) revert GatewayNotSupported(l1Token, gateway);
        if (msg.value != _gasValue(g)) revert NativeValueMismatch(_gasValue(g), msg.value);
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        uint256 before_ = _before(l1Token);
        uint256 ethBefore = _before(NATIVE);
        uint256 gross = _pull(l1Token, amount);
        net = gross - _takeFee(FEE_PRODUCT, l1Token, gross, bps);
        if (net == 0) revert ZeroAmount();
        _routeErc20(gateway, l1Token, l2Recipient, net, g);
        _assertUnchanged(l1Token, before_);
        _assertUnchanged(NATIVE, ethBefore);
        emit CanonicalDepositViaOmega(msg.sender, l2Recipient, l1Token, gross, net, 0);
    }

    /// @dev to = both refund addresses = the user's L2 address (not aliased); value exactly covers the ticket.
    function _ethTicket(address l2Recipient, uint256 net, RetryableGas calldata g, uint256 gasValue)
        private
        returns (uint256)
    {
        return INBOX.unsafeCreateRetryableTicket{value: net + gasValue}(
            l2Recipient, net, g.maxSubmissionCost, l2Recipient, l2Recipient, g.gasLimit, g.maxFeePerGas, ""
        );
    }

    /// @dev Exact allowance to the standard gateway (it pulls with transferFrom), reset afterwards.
    function _routeErc20(address gateway, address l1Token, address l2Recipient, uint256 net, RetryableGas calldata g)
        private
    {
        _approveExact(l1Token, gateway, net);
        GATEWAY_ROUTER.outboundTransfer{value: msg.value}(
            l1Token, l2Recipient, net, g.gasLimit, g.maxFeePerGas, abi.encode(g.maxSubmissionCost, bytes(""))
        );
        _resetApproval(l1Token, gateway);
    }

    function _gasValue(RetryableGas calldata g) internal pure returns (uint256) {
        // gasLimit / maxFeePerGas of 1 are the Inbox's "estimate only" magic values; below 21 000 gas an ETH ticket is
        // never auto-redeemed. A zero submission cost would be refused by the Inbox anyway.
        if (g.gasLimit < MIN_RETRYABLE_GAS || g.maxFeePerGas <= 1 || g.maxSubmissionCost == 0) revert BadRetryableGas();
        return g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
    }
}
