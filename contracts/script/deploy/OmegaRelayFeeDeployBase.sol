// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaRelayFeeWrapper} from "../../src/fees/OmegaRelayFeeWrapper.sol";
import {IRelayDepository} from "../../src/fees/interfaces/IRelayDepository.sol";

/// @title OmegaRelayFeeDeployBase — config, pre-deploy validation and post-deploy checks of the Relay fee ADD-ON
///        (docs/relay-fee.md). It deploys ONE OmegaRelayFeeWrapper next to the EXISTING core deployment and changes no
///        core contract: the rate is the deployed OmegaFeeConfig's BRIDGE_FAST (already in the table, 10 bps), fees go
///        to the deployed, ownerless bridge OmegaFeeSink (→ FeeCollector → 40 / 50 / 10). The wrapper has no roles.
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/relayfee.config.json). Core addresses: $OMEGA_CORE_DEPLOYMENT or
///         `.coreDeployment` (the flat file of the core scripts or the /admin/deploy deployments file).
abstract contract OmegaRelayFeeDeployBase is OmegaDeployBase {
    bytes32 internal constant FAST_PRODUCT = keccak256("BRIDGE_FAST");

    struct RCore {
        address feeConfig;
        address feeSink;
        address feeCollector;
        address depository;
    }

    string internal coreJson;
    string internal corePrefix;

    function _loadCore() internal returns (RCore memory c) {
        string memory p = vm.envOr("OMEGA_CORE_DEPLOYMENT", vm.parseJsonString(cfg, ".coreDeployment"));
        coreJson = vm.readFile(p);
        corePrefix = vm.keyExistsJson(coreJson, ".contracts") ? ".contracts." : ".";
        c.feeConfig = _core("feeConfig");
        c.feeSink = _core("bridgeFeeSink");
        c.feeCollector = _core("feeCollector");
        c.depository = _a(".relay.depository");
        console2.log("core deployment", p);
    }

    function _core(string memory k) internal view returns (address) {
        string memory key = string.concat(corePrefix, k);
        if (!vm.keyExistsJson(coreJson, key)) revert Config(string.concat("core deployment has no ", k));
        return vm.parseJsonAddress(coreJson, key);
    }

    /// @notice Read-only checks before any transaction: core fee table and bridge sink, the BRIDGE_FAST product, and
    ///         the Relay depository's exact runtime code (pinned codehash: the plan fails if Relay replaced it).
    function _validateRelayFee(RCore memory c) internal {
        _requireCode(c.feeConfig, "core fee table");
        _requireCode(c.feeSink, "core bridge fee sink");
        _requireCode(c.depository, "relay.depository");
        if (_word(c.feeConfig, abi.encodeWithSignature("MAX_FEE_BPS()"), "fee table MAX_FEE_BPS") != 100) {
            revert ExternalCheckFailed("core fee table: MAX_FEE_BPS != 100");
        }
        OmegaFeeSink s = OmegaFeeSink(payable(c.feeSink));
        if (address(s.COLLECTOR()) != c.feeCollector) revert ExternalCheckFailed("bridge fee sink: COLLECTOR != core FeeCollector");
        FeeCollector.Product memory p = FeeCollector(payable(c.feeCollector)).getProduct(s.PRODUCT_ID());
        if (p.adapter != c.feeSink || !p.active) revert ExternalCheckFailed("bridge fee sink: not the active FeeCollector product adapter");
        if (!OmegaFeeConfig(c.feeConfig).isProduct(FAST_PRODUCT)) revert ExternalCheckFailed("BRIDGE_FAST is not in the core fee table");
        if (c.depository.codehash != vm.parseJsonBytes32(cfg, ".relay.depositoryCodehash")) {
            revert ExternalCheckFailed("relay.depository runtime code differs from relay.depositoryCodehash");
        }
        console2.log("external ok: core fee table / bridge fee sink / BRIDGE_FAST / Relay depository code");
    }

    function _deployWrapper(RCore memory c) internal returns (address) {
        return address(new OmegaRelayFeeWrapper(IOmegaFeeConfig(c.feeConfig), c.feeSink, IRelayDepository(c.depository)));
    }

    function _checkRelayFee(RCore memory c, address w) internal {
        if (w == address(0) || w.code.length == 0) {
            _check(false, "OmegaRelayFeeWrapper deployed");
            return;
        }
        OmegaRelayFeeWrapper r = OmegaRelayFeeWrapper(payable(w));
        _check(address(r.FEE_CONFIG()) == c.feeConfig, "OmegaRelayFeeWrapper.FEE_CONFIG == core OmegaFeeConfig");
        _check(r.FEE_SINK() == c.feeSink, "OmegaRelayFeeWrapper.FEE_SINK == core bridge OmegaFeeSink");
        _check(address(r.DEPOSITORY()) == c.depository, "OmegaRelayFeeWrapper.DEPOSITORY == relay.depository");
        _check(r.FEE_PRODUCT() == FAST_PRODUCT, "OmegaRelayFeeWrapper.FEE_PRODUCT == BRIDGE_FAST");
        _check(r.MAX_FEE_BPS() == 100, "OmegaRelayFeeWrapper.MAX_FEE_BPS == 100 (1% ceiling)");
        _check(!_hasAdminSurface(w), "OmegaRelayFeeWrapper: no owner / admin / role / pause function answers");
        _check(c.depository.codehash == vm.parseJsonBytes32(cfg, ".relay.depositoryCodehash"), "Relay depository code == pinned codehash");
        _check(OmegaFeeConfig(c.feeConfig).feeBps(FAST_PRODUCT) <= 100, "BRIDGE_FAST fee <= 1%");
        // RT2-D-01 / RT3-D-01: a donation to the precomputed CREATE address must not fail the run (credited to nobody).
        if (w.balance == 0) _check(true, "OmegaRelayFeeWrapper holds no ETH");
        else console2.log("NOTE OmegaRelayFeeWrapper holds ETH it did not take in (a donation to a precomputed address; harmless, credited to nobody)");
    }

    function _writeRelayFee(RCore memory c, address w, string memory path) internal {
        string memory o = "relayfee";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "relayFeeConfig", c.feeConfig);
        vm.serializeAddress(o, "relayFeeSink", c.feeSink);
        vm.serializeAddress(o, "relayDepository", c.depository);
        string memory out = vm.serializeAddress(o, "relayFeeWrapper", w);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readWrapper(string memory path) internal view returns (address) {
        return vm.parseJsonAddress(vm.readFile(path), ".relayFeeWrapper");
    }
}
