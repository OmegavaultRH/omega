// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaVaultFactoryV2DeployBase} from "./OmegaVaultFactoryV2DeployBase.sol";

/// @title VerifyOmegaVaultFactoryV2 — read-only checks of the second vault factory ($OMEGA_DEPLOYMENT). Sends nothing.
contract VerifyOmegaVaultFactoryV2 is OmegaVaultFactoryV2DeployBase {
    function run() external {
        _loadConfig();
        VCore memory c = _loadCore();
        address f = _readFactory(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkFactory(c, f);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
