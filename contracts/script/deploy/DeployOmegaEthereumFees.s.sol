// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaFeeWrapperBase} from "../../src/fees/OmegaFeeWrapperBase.sol";
import {
    IArbInboxRetryable, IL1GatewayRouterOut, IAcrossSpokePoolV3
} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";

/// @title OmegaEthereumFeesBase — config, external probes and checks of the Ethereum-side fee contracts.
abstract contract OmegaEthereumFeesBase is OmegaDeployBase {
    struct EthFees {
        address forwarder; // OmegaL1FeeForwarder (ownerless)
        address feeConfig; // OmegaFeeConfig on Ethereum (owner = roles.feeOwner)
        address bridgeWrapper; // OmegaL1BridgeFeeWrapper
        address acrossWrapper; // OmegaAcrossFeeWrapper (zero when fees.acrossSpokePool is zero)
    }

    function _ethProducts() internal pure returns (string[2] memory) {
        return ["BRIDGE_OFFICIAL", "BRIDGE_ACROSS"];
    }

    function _bool(address t, bytes memory data) internal view returns (bool ok, bool v) {
        bytes memory r;
        (ok, r) = t.staticcall(data);
        ok = ok && r.length >= 32;
        if (ok) v = abi.decode(r, (bool));
    }

    function _addr(address t, bytes memory data) internal view returns (address a) {
        (bool ok, bytes memory r) = t.staticcall(data);
        if (ok && r.length >= 32) a = abi.decode(r, (address));
    }

    /// @notice Read-only probes of the Ethereum contracts the wrappers call. Reverts before any transaction.
    function _validateEthExternals() internal view {
        if (block.chainid != 1) revert Config("Ethereum fee phase expects chain 1 (or a local fork of it)");
        address inbox = _a(".fees.inbox");
        address router = _a(".fees.l1GatewayRouter");
        address std = _a(".fees.standardGateway");
        address weth = _a(".fees.weth");
        _requireCode(inbox, "fees.inbox");
        _word(inbox, abi.encodeWithSignature("calculateRetryableSubmissionFee(uint256,uint256)", uint256(0), uint256(1 gwei)), "Inbox.calculateRetryableSubmissionFee");
        (bool ok, bool paused) = _bool(inbox, abi.encodeWithSignature("paused()"));
        if (!ok || paused) revert ExternalCheckFailed("fees.inbox: paused() true or missing");
        _requireCode(router, "fees.l1GatewayRouter");
        _requireCode(std, "fees.standardGateway");
        if (_addr(router, abi.encodeWithSignature("defaultGateway()")) != std) revert ExternalCheckFailed("L1GatewayRouter.defaultGateway() != fees.standardGateway");
        if (_addr(router, abi.encodeWithSignature("inbox()")) != inbox) revert ExternalCheckFailed("L1GatewayRouter.inbox() != fees.inbox");
        if (_addr(std, abi.encodeWithSignature("router()")) != router) revert ExternalCheckFailed("standard gateway router() != fees.l1GatewayRouter");
        if (_addr(std, abi.encodeWithSignature("inbox()")) != inbox) revert ExternalCheckFailed("standard gateway inbox() != fees.inbox");
        _validateErc20(weth, "fees.weth");
        address l2s = _a(".fees.l2FeeSink");
        if (l2s == address(0)) revert Config("fees.l2FeeSink is zero: set it to bridgeFeeSink of the 4663 deployment");
        address sp = _a(".fees.acrossSpokePool");
        if (sp != address(0)) {
            _requireCode(sp, "fees.acrossSpokePool");
            if (_word(sp, abi.encodeWithSignature("chainId()"), "SpokePool.chainId()") != 1) revert ExternalCheckFailed("SpokePool.chainId() != 1");
            if (_addr(sp, abi.encodeWithSignature("wrappedNativeToken()")) != weth) revert ExternalCheckFailed("SpokePool.wrappedNativeToken() != fees.weth");
        }
        for (uint256 i = 0; i < 2; ++i) {
            if (_u(string.concat(".fees.starting.", _ethProducts()[i])) > 100) revert Config("fees.starting above the 1% ceiling");
        }
        _role("feeOwner");
        _role("feeGuardian");
        console2.log("external ok: Ethereum Inbox / L1GatewayRouter / standard gateway / WETH / SpokePool");
    }

    function _deployEth() internal returns (EthFees memory e) {
        OmegaL1FeeForwarder fwd = new OmegaL1FeeForwarder(
            IArbInboxRetryable(_a(".fees.inbox")),
            IL1GatewayRouterOut(_a(".fees.l1GatewayRouter")),
            _a(".fees.standardGateway"),
            _a(".fees.weth"),
            _a(".fees.l2FeeSink")
        );
        bytes32[] memory p = new bytes32[](2);
        uint16[] memory b = new uint16[](2);
        for (uint256 i = 0; i < 2; ++i) {
            p[i] = keccak256(bytes(_ethProducts()[i]));
            b[i] = uint16(_u(string.concat(".fees.starting.", _ethProducts()[i])));
        }
        OmegaFeeConfig fc = new OmegaFeeConfig(_role("feeOwner"), _role("feeGuardian"), address(fwd), p, b, new address[](0));
        OmegaL1BridgeFeeWrapper w = new OmegaL1BridgeFeeWrapper(
            IOmegaFeeConfig(address(fc)),
            address(fwd),
            IArbInboxRetryable(_a(".fees.inbox")),
            IL1GatewayRouterOut(_a(".fees.l1GatewayRouter")),
            _a(".fees.standardGateway")
        );
        e.forwarder = address(fwd);
        e.feeConfig = address(fc);
        e.bridgeWrapper = address(w);
        address sp = _a(".fees.acrossSpokePool");
        if (sp != address(0)) {
            e.acrossWrapper = address(new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(fc)), address(fwd), IAcrossSpokePoolV3(sp)));
        }
    }

    function _checkEth(EthFees memory e) internal {
        _check(e.forwarder.code.length > 0 && e.feeConfig.code.length > 0 && e.bridgeWrapper.code.length > 0, "code at forwarder / fee config / bridge wrapper");
        OmegaL1FeeForwarder fwd = OmegaL1FeeForwarder(payable(e.forwarder));
        _check(address(fwd.INBOX()) == _a(".fees.inbox"), "OmegaL1FeeForwarder.INBOX == fees.inbox");
        _check(address(fwd.GATEWAY_ROUTER()) == _a(".fees.l1GatewayRouter"), "OmegaL1FeeForwarder.GATEWAY_ROUTER == fees.l1GatewayRouter");
        _check(fwd.STANDARD_GATEWAY() == _a(".fees.standardGateway"), "OmegaL1FeeForwarder.STANDARD_GATEWAY == fees.standardGateway");
        _check(fwd.WETH() == _a(".fees.weth"), "OmegaL1FeeForwarder.WETH == fees.weth");
        _check(fwd.L2_FEE_SINK() == _a(".fees.l2FeeSink"), "OmegaL1FeeForwarder.L2_FEE_SINK == fees.l2FeeSink (4663 bridge OmegaFeeSink)");
        _check(!_hasAdminSurface(e.forwarder), "OmegaL1FeeForwarder: no owner / admin / role / pause function answers");

        OmegaFeeConfig fc = OmegaFeeConfig(e.feeConfig);
        _check(fc.owner() == _role("feeOwner") && fc.owner() != deployer, "Ethereum OmegaFeeConfig.owner == roles.feeOwner");
        _check(fc.pendingOwner() != deployer, "Ethereum OmegaFeeConfig: deployer is not pendingOwner");
        _check(fc.guardian() == _role("feeGuardian"), "Ethereum OmegaFeeConfig.guardian == roles.feeGuardian");
        _check(fc.MAX_FEE_BPS() == 100, "Ethereum OmegaFeeConfig.MAX_FEE_BPS == 100");
        _check(fc.feeRecipient() == e.forwarder, "Ethereum OmegaFeeConfig.feeRecipient == OmegaL1FeeForwarder");
        for (uint256 i = 0; i < 2; ++i) {
            bytes32 pid = keccak256(bytes(_ethProducts()[i]));
            (, uint64 eta) = fc.pendingFee(pid);
            uint256 want = _u(string.concat(".fees.starting.", _ethProducts()[i]));
            _check(fc.isProduct(pid) && (fc.feeBps(pid) == want || eta != 0), string.concat("Ethereum fee ", _ethProducts()[i], " == config (or a public queued change)"));
        }

        OmegaL1BridgeFeeWrapper w = OmegaL1BridgeFeeWrapper(payable(e.bridgeWrapper));
        _check(address(w.FEE_CONFIG()) == e.feeConfig && w.FEE_SINK() == e.forwarder, "OmegaL1BridgeFeeWrapper: FEE_CONFIG / FEE_SINK");
        _check(address(w.INBOX()) == _a(".fees.inbox") && address(w.GATEWAY_ROUTER()) == _a(".fees.l1GatewayRouter"), "OmegaL1BridgeFeeWrapper: INBOX / GATEWAY_ROUTER");
        _check(w.STANDARD_GATEWAY() == _a(".fees.standardGateway"), "OmegaL1BridgeFeeWrapper.STANDARD_GATEWAY == fees.standardGateway");
        _check(w.FEE_PRODUCT() == keccak256("BRIDGE_OFFICIAL"), "OmegaL1BridgeFeeWrapper.FEE_PRODUCT == BRIDGE_OFFICIAL");
        _check(!_hasAdminSurface(e.bridgeWrapper), "OmegaL1BridgeFeeWrapper: no owner / admin / role / pause function answers");
        // RT2-D-01: ETH can be forced into a precomputed address (SELFDESTRUCT); a stray balance is not a failure.
        if (e.bridgeWrapper.balance == 0) _check(true, "OmegaL1BridgeFeeWrapper: holds no ETH");
        else console2.log("NOTE OmegaL1BridgeFeeWrapper: holds ETH it did not create (forced send; harmless, credited to nobody)");

        address sp = _a(".fees.acrossSpokePool");
        if (sp == address(0)) {
            _check(e.acrossWrapper == address(0), "no Ethereum Across wrapper (fees.acrossSpokePool is zero)");
        } else {
            OmegaAcrossFeeWrapper a = OmegaAcrossFeeWrapper(payable(e.acrossWrapper));
            _check(e.acrossWrapper.code.length > 0, "code at Ethereum OmegaAcrossFeeWrapper");
            _check(address(a.SPOKE_POOL()) == sp && a.WRAPPED_NATIVE() == _a(".fees.weth"), "Ethereum OmegaAcrossFeeWrapper: SPOKE_POOL / WRAPPED_NATIVE");
            _check(address(a.FEE_CONFIG()) == e.feeConfig && a.FEE_SINK() == e.forwarder, "Ethereum OmegaAcrossFeeWrapper: FEE_CONFIG / FEE_SINK");
            _check(!_hasAdminSurface(e.acrossWrapper), "Ethereum OmegaAcrossFeeWrapper: no owner / admin / role / pause function answers");
        }
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }

    function _writeEth(EthFees memory e, string memory path) internal {
        string memory o = "omegaEth";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "l1FeeForwarder", e.forwarder);
        vm.serializeAddress(o, "l1FeeConfig", e.feeConfig);
        vm.serializeAddress(o, "l1BridgeFeeWrapper", e.bridgeWrapper);
        string memory out = vm.serializeAddress(o, "l1AcrossFeeWrapper", e.acrossWrapper);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readEth(string memory path) internal view returns (EthFees memory e) {
        string memory j = vm.readFile(path);
        e.forwarder = vm.parseJsonAddress(j, ".l1FeeForwarder");
        e.feeConfig = vm.parseJsonAddress(j, ".l1FeeConfig");
        e.bridgeWrapper = vm.parseJsonAddress(j, ".l1BridgeFeeWrapper");
        e.acrossWrapper = vm.parseJsonAddress(j, ".l1AcrossFeeWrapper");
    }
}

/// @title DeployOmegaEthereumFees — the separate Ethereum-mainnet phase of the fee wrappers (docs/economics/fees.md §8).
/// @notice Run AFTER the 4663 deployment (fees.l2FeeSink = its bridgeFeeSink). Nothing here has a deployer role:
///         the forwarder and wrappers have no owner; OmegaFeeConfig is owned by roles.feeOwner from construction.
///           Simulate: OMEGA_DEPLOY_CONFIG=deploy/ethereum.config.json forge script \
///             script/deploy/DeployOmegaEthereumFees.s.sol --rpc-url <ethereum> --sender <deployer>
///           Broadcast: docs/deployment/mainnet-runbook.md (hardware wallet / keystore only).
contract DeployOmegaEthereumFees is OmegaEthereumFeesBase {
    function run() external returns (EthFees memory e) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        _validateEthExternals();
        vm.startBroadcast(deployer);
        e = _deployEth();
        vm.stopBroadcast();
        _checkEth(e);
        _writeEth(e, vm.parseJsonString(cfg, ".output"));
        console2.log("OmegaL1FeeForwarder", e.forwarder);
        console2.log("OmegaFeeConfig (Ethereum)", e.feeConfig);
        console2.log("OmegaL1BridgeFeeWrapper", e.bridgeWrapper);
        console2.log("OmegaAcrossFeeWrapper (Ethereum)", e.acrossWrapper);
    }
}
