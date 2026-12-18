// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed, not audited.
// =====================================================================================================

import {ShieldedActionBase} from "./ShieldedActionBase.sol";
import {IShieldedPoolRegistry} from "../interfaces/IShieldedAction.sol";
import {IOmegaFeeConfig} from "../../economics/interfaces/IOmegaFeeConfig.sol";

/// @notice ArbSys precompile (0x64) on an Arbitrum Orbit chain.
interface IArbSysMinimal {
    function withdrawEth(address destination) external payable returns (uint256);
}

/// @notice Arbitrum L2GatewayRouter (child-chain side of the canonical token bridge).
interface IL2GatewayRouterMinimal {
    function outboundTransfer(address l1Token, address to, uint256 amount, bytes calldata data)
        external
        payable
        returns (bytes memory);
    function calculateL2TokenAddress(address l1Token) external view returns (address);
    function getGateway(address l1Token) external view returns (address);
}

/// @title ShieldedBridgeAdapter
/// @notice Private bridge out: a note is spent straight into a canonical-bridge withdrawal to Ethereum, so the
///         L2→L1 message names this adapter as the L2 sender, not a public account of the note owner.
///         - Native ETH pool: `ArbSys(0x64).withdrawEth{value: amount}(l1Recipient)`.
///         - ERC-20 pool: `L2GatewayRouter.outboundTransfer(l1Token, l1Recipient, amount, "")`, only when a
///           gateway router is configured and `calculateL2TokenAddress(l1Token)` equals the pool's asset (so the
///           burned L2 token is exactly the note's asset). Robinhood Chain 4663 L2GatewayRouter, verified in
///           packages/chain/src/canonicalBridge.ts: 0x1E324B9316138CA9a73F960213621AD1aaf01B89.
///         The L1 claim (Outbox.executeTransaction after the challenge period, ~6.4 days on 4663) is a separate,
///         public step on Ethereum by anyone holding the proof; it pays `l1Recipient`, which is public on both
///         chains. Amount and timing are public too.
///         Omega fee: RELAY_MARGIN (OmegaFeeConfig, default 0.10 %) of the spent amount goes to FEE_SINK, in the pool
///         asset, before the bridge call; the rest is bridged. `maxFeeBps` in the action (bound by the proof) caps it.
///         The official bridge itself charges Omega nothing extra.
contract ShieldedBridgeAdapter is ShieldedActionBase {
    address public constant ARBSYS = address(0x64);
    bytes32 public constant FEE_PRODUCT = keccak256("RELAY_MARGIN");
    /// L2GatewayRouter, or address(0) to disable ERC-20 bridging (ETH only).
    IL2GatewayRouterMinimal public immutable GATEWAY_ROUTER;

    struct BridgeAction {
        address l1Recipient; // receiver on Ethereum
        address l1Token; // address(0) for ETH; else the L1 token whose L2 counterpart is the pool asset
        uint16 maxFeeBps; // highest Omega fee (RELAY_MARGIN) the user accepts; the current rate is charged
    }

    event ShieldedBridgeOut(address indexed sourcePool, address indexed l1Recipient, address l1Token, uint256 amount);

    error TokenRouteMismatch(address l1Token, address l2Token, address asset);
    error Erc20BridgeDisabled();

    constructor(
        IShieldedPoolRegistry registry,
        IL2GatewayRouterMinimal gatewayRouter,
        IOmegaFeeConfig feeConfig,
        address feeSink
    ) ShieldedActionBase(registry, feeConfig, feeSink) {
        if (address(gatewayRouter) != address(0) && address(gatewayRouter).code.length == 0) revert InvalidConfig();
        GATEWAY_ROUTER = gatewayRouter;
    }

    function encode(address l1Recipient, address l1Token, uint16 maxFeeBps) external pure returns (bytes memory) {
        return abi.encode(BridgeAction(l1Recipient, l1Token, maxFeeBps));
    }

    /// @notice Omega fee this adapter would take from `amount` right now.
    function quoteFee(uint256 amount) external view returns (uint256 fee, uint16 bps) {
        bps = _feeBps(FEE_PRODUCT);
        fee = amount * bps / 10_000;
    }

    function _act(address sourcePool, address asset, uint256 amount, bytes calldata data) internal override {
        BridgeAction memory a = abi.decode(data, (BridgeAction));
        if (a.l1Recipient == address(0)) revert InvalidAction();
        uint16 bps = _feeBps(FEE_PRODUCT);
        if (bps > a.maxFeeBps) revert FeeAboveSigned(bps, a.maxFeeBps);
        amount -= _takeFee(FEE_PRODUCT, asset, amount, bps);
        if (asset == NATIVE) {
            if (a.l1Token != address(0)) revert InvalidAction();
            IArbSysMinimal(ARBSYS).withdrawEth{value: amount}(a.l1Recipient);
        } else {
            IL2GatewayRouterMinimal r = GATEWAY_ROUTER;
            if (address(r) == address(0)) revert Erc20BridgeDisabled();
            if (a.l1Token == address(0)) revert InvalidAction();
            address l2Token = r.calculateL2TokenAddress(a.l1Token);
            if (l2Token != asset) revert TokenRouteMismatch(a.l1Token, l2Token, asset);
            // Standard / WETH gateways burn via bridgeBurn and need no allowance; an exact, reset allowance keeps
            // custom gateways that pull with transferFrom working. The base contract checks exactly `amount` left.
            address gateway = r.getGateway(a.l1Token);
            _approve(asset, gateway, amount);
            r.outboundTransfer(a.l1Token, a.l1Recipient, amount, "");
            _approve(asset, gateway, 0);
        }
        emit ShieldedBridgeOut(sourcePool, a.l1Recipient, a.l1Token, amount);
    }
}
