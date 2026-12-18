// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaSwapRouterDeployBase} from "./OmegaSwapRouterDeployBase.sol";

/// @title VerifyOmegaSwapRouter — read-only checks of a swap router add-on deployment ($OMEGA_DEPLOYMENT, written by
///        DeployOmegaSwapRouter) against its config and the core deployment. Sends nothing.
contract VerifyOmegaSwapRouter is OmegaSwapRouterDeployBase {
    function run() external {
        _loadConfig();
        SCore memory c = _loadCore();
        address r = _readRouter(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkSwapRouter(c, r);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
