// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaFeeWrapperBase} from "./OmegaFeeWrapperBase.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IArbSysWithdraw, IL2GatewayRouterOut} from "./interfaces/IFeeWrapperExternals.sol";

/// @title OmegaCanonicalWithdrawFeeWrapper — official bridge Robinhood Chain → Ethereum with the Omega fee (product
///        BRIDGE_OFFICIAL). LOCAL PROTOTYPE, not reviewed, not deployed. Lives on the child chain (4663).
/// @notice One transaction: take the governed Omega fee, then start the canonical withdrawal of the rest with the
///         USER's `l1Recipient` as destination:
///           - ETH:    ArbSys(0x64).withdrawEth{value: net}(l1Recipient).
///           - ERC-20: L2GatewayRouter.outboundTransfer(l1Token, l1Recipient, net, "") for the L2 token that the
///                     router maps `l1Token` to (the gateway burns it from this wrapper).
///         The L2→L1 message names this wrapper as the L2 sender (`caller` in L2ToL1Tx) and the user as destination.
///         The claim on Ethereum (Outbox.executeTransaction after the challenge period) can be sent by anyone with the
///         proof and pays the DESTINATION — the user — never this wrapper: Outbox calls `l1Recipient` with the ETH, and
///         the L1 gateway's finalizeInboundTransfer pays its `_to` (= l1Recipient). The wrapper keeps nothing and has no
///         role in the claim.
contract OmegaCanonicalWithdrawFeeWrapper is OmegaFeeWrapperBase {
    bytes32 public constant FEE_PRODUCT = keccak256("BRIDGE_OFFICIAL");
    address public constant ARBSYS = address(0x64);
    /// Child-chain L2GatewayRouter, or address(0) for ETH only.
    IL2GatewayRouterOut public immutable GATEWAY_ROUTER;

    event CanonicalWithdrawalViaOmega(
        address indexed from, address indexed l1Recipient, address indexed l1Token, address l2Token, uint256 grossAmount, uint256 bridgedAmount
    );

    error Erc20Disabled();
    error UnknownTokenRoute(address l1Token, address l2Token);

    constructor(IOmegaFeeConfig feeConfig, address feeSink, IL2GatewayRouterOut gatewayRouter)
        OmegaFeeWrapperBase(feeConfig, feeSink)
    {
        if (address(gatewayRouter) != address(0) && address(gatewayRouter).code.length == 0) revert InvalidConfig();
        GATEWAY_ROUTER = gatewayRouter;
    }

    function quoteFee(uint256 amount) external view returns (uint256 fee, uint16 bps, uint256 net) {
        (fee, bps) = _quote(FEE_PRODUCT, amount);
        net = amount - fee;
    }

    /// @notice Withdraw msg.value ETH (gross) to `l1Recipient` on Ethereum, minus the Omega fee.
    function withdrawEth(address l1Recipient, uint16 maxFeeBps, uint64 deadline)
        external
        payable
        nonReentrant
        returns (uint256 net)
    {
        _checkDeadline(deadline);
        if (l1Recipient == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        uint256 before_ = _before(NATIVE);
        net = msg.value - _takeFee(FEE_PRODUCT, NATIVE, msg.value, bps);
        if (net == 0) revert ZeroAmount();
        IArbSysWithdraw(ARBSYS).withdrawEth{value: net}(l1Recipient);
        _assertUnchanged(NATIVE, before_);
        emit CanonicalWithdrawalViaOmega(msg.sender, l1Recipient, address(0), address(0), msg.value, net);
    }

    /// @notice Withdraw `amount` (gross) of the L2 counterpart of `l1Token` to `l1Recipient` on Ethereum.
    function withdrawErc20(address l1Token, uint256 amount, address l1Recipient, uint16 maxFeeBps, uint64 deadline)
        external
        nonReentrant
        returns (uint256 net)
    {
        _checkDeadline(deadline);
        IL2GatewayRouterOut r = GATEWAY_ROUTER;
        if (address(r) == address(0)) revert Erc20Disabled();
        if (l1Recipient == address(0) || l1Token == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        address l2Token = r.calculateL2TokenAddress(l1Token);
        if (l2Token == address(0) || l2Token.code.length == 0) revert UnknownTokenRoute(l1Token, l2Token);
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        uint256 before_ = _before(l2Token);
        uint256 gross = _pull(l2Token, amount);
        net = gross - _takeFee(FEE_PRODUCT, l2Token, gross, bps);
        if (net == 0) revert ZeroAmount();
        // Standard / WETH gateways burn from this wrapper (bridgeBurn) and need no allowance; an exact, reset allowance
        // keeps custom gateways that pull with transferFrom working. The balance check proves exactly `net` left.
        address gateway = r.getGateway(l1Token);
        _approveExact(l2Token, gateway, net);
        r.outboundTransfer(l1Token, l1Recipient, net, "");
        _resetApproval(l2Token, gateway);
        _assertUnchanged(l2Token, before_);
        emit CanonicalWithdrawalViaOmega(msg.sender, l1Recipient, l1Token, l2Token, gross, net);
    }
}
