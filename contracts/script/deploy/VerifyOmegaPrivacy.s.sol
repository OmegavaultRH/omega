// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaPrivacyDeployBase} from "./OmegaPrivacyDeployBase.sol";

/// @title VerifyOmegaPrivacy — read-only checks of a privacy add-on deployment ($OMEGA_DEPLOYMENT, written by
///        DeployOmegaPrivacy) against its config, the repo PLONK verifiers and the core deployment. Sends nothing.
contract VerifyOmegaPrivacy is OmegaPrivacyDeployBase {
    function run() external {
        _loadConfig();
        PCore memory c = _loadCore();
        _loadVerifiers();
        PAddon memory a = _readPrivacy(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkPrivacyAddon(c, a);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
