// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";

/// @title OmegaVaultFactoryV2DeployBase — a second OmegaVaultFactory next to the deployed core (vault recovery delay
///        "None", PR #57: OmegaVault.MIN_RECOVERY_DELAY = 0). The factory has no owner; its only argument is the
///        DEPLOYED ML-DSA-65 verifier. The first factory stays: vaults it made keep their 2-day minimum and stay valid
///        Omega vaults (the app checks isVault on both factories). Nothing in the core changes.
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/vaultfactory.config.json). Core: $OMEGA_CORE_DEPLOYMENT or `.coreDeployment`.
abstract contract OmegaVaultFactoryV2DeployBase is OmegaDeployBase {
    struct VCore {
        address verifier;
        address factoryV1;
    }

    string internal coreJson;
    string internal corePrefix;

    function _loadCore() internal returns (VCore memory c) {
        string memory p = vm.envOr("OMEGA_CORE_DEPLOYMENT", vm.parseJsonString(cfg, ".coreDeployment"));
        coreJson = vm.readFile(p);
        corePrefix = vm.keyExistsJson(coreJson, ".contracts") ? ".contracts." : ".";
        c.verifier = _core("mldsaVerifier");
        c.factoryV1 = _core("vaultFactory");
        console2.log("core deployment", p);
    }

    function _core(string memory k) internal view returns (address) {
        string memory key = string.concat(corePrefix, k);
        if (!vm.keyExistsJson(coreJson, key)) revert Config(string.concat("core deployment has no ", k));
        return vm.parseJsonAddress(coreJson, key);
    }

    function _validateCore(VCore memory c) internal view {
        _requireCode(c.verifier, "core ML-DSA-65 verifier");
        _requireCode(c.factoryV1, "core vault factory");
        if (address(OmegaVaultFactory(c.factoryV1).verifier()) != c.verifier) revert ExternalCheckFailed("core vault factory: verifier != core mldsaVerifier");
        if (vm.parseJsonAddress(cfg, ".mldsaVerifier") != c.verifier) revert Config("config.mldsaVerifier != core mldsaVerifier");
        console2.log("external ok: core verifier and first vault factory");
    }

    function _deployFactory(VCore memory c) internal returns (address) {
        return address(new OmegaVaultFactory(IPQVerifier(c.verifier)));
    }

    function _checkFactory(VCore memory c, address f) internal {
        if (f == address(0) || f.code.length == 0) {
            _check(false, "OmegaVaultFactory (v2) deployed");
            return;
        }
        OmegaVaultFactory v = OmegaVaultFactory(f);
        _check(f != c.factoryV1, "new factory is not the first factory");
        _check(address(v.verifier()) == c.verifier, "OmegaVaultFactory(v2).verifier == core MLDSA65Verifier");
        _check(!_hasAdminSurface(f), "OmegaVaultFactory(v2): no owner / admin / role / pause function answers");
        _check(!v.isVault(c.factoryV1) && !v.isVault(address(0)), "OmegaVaultFactory(v2).isVault is false for non-vaults");
        // The vault code it creates is the compiled OmegaVault (recovery-delay floor 0): the plan checks the factory's
        // runtime code, which embeds that creation code, against the compiled artifact.
        if (f.balance == 0) _check(true, "OmegaVaultFactory(v2) holds no ETH");
        else console2.log("NOTE OmegaVaultFactory(v2) holds ETH it did not take in (a donation to a precomputed address; harmless)");
    }

    function _writeFactory(VCore memory c, address f, string memory path) internal {
        string memory o = "vaultfactory";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "vaultFactoryVerifier", c.verifier);
        string memory out = vm.serializeAddress(o, "vaultFactoryV2", f);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readFactory(string memory path) internal view returns (address) {
        return vm.parseJsonAddress(vm.readFile(path), ".vaultFactoryV2");
    }
}
