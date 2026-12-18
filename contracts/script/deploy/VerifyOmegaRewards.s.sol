// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaEconomicsDeployBase} from "./OmegaEconomicsDeployBase.sol";

/// @title VerifyOmegaRewards — read-only checks of the rewards add-on ($OMEGA_DEPLOYMENT, written by DeployOmegaRewards).
contract VerifyOmegaRewards is OmegaEconomicsDeployBase {
    function run() external {
        _loadConfig();
        (address locker, address omega,) = _loadRewards();
        string memory j = vm.readFile(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        string memory pre = vm.keyExistsJson(j, ".contracts") ? ".contracts." : ".";
        _checkRewards(locker, omega, vm.parseJsonAddress(j, string.concat(pre, "eligibilityAdapter")));
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
