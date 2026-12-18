// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaXChainDeployBase} from "./OmegaXChainDeployBase.sol";

/// @title VerifyOmegaXChain — read-only checks of a cross-chain add-on deployment ($OMEGA_DEPLOYMENT, written by
///        DeployOmegaXChain) against its config and the core deployment. Sends nothing.
contract VerifyOmegaXChain is OmegaXChainDeployBase {
    function run() external {
        _loadConfig();
        XCore memory c = _loadCore();
        address endpoint = _readEndpoint(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")), c.child);
        _checkXChain(c, endpoint);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
