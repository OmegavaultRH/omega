// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaAgentWalletFactoryDeployBase} from "./OmegaAgentWalletFactoryDeployBase.sol";

/// @title VerifyOmegaAgentWalletFactory — read-only checks of the agent wallet factory ($OMEGA_DEPLOYMENT). Sends nothing.
contract VerifyOmegaAgentWalletFactory is OmegaAgentWalletFactoryDeployBase {
    function run() external {
        _loadConfig();
        address f = _readFactory(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkFactory(f);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
