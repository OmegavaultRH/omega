// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaRelayFeeDeployBase} from "./OmegaRelayFeeDeployBase.sol";

/// @title VerifyOmegaRelayFee — read-only checks of a Relay fee add-on deployment ($OMEGA_DEPLOYMENT, written by
///        DeployOmegaRelayFee) against its config and the core deployment. Sends nothing.
contract VerifyOmegaRelayFee is OmegaRelayFeeDeployBase {
    function run() external {
        _loadConfig();
        RCore memory c = _loadCore();
        address w = _readWrapper(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkRelayFee(c, w);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
