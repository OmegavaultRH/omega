// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaAgentWalletFactoryV2DeployBase} from "./OmegaAgentWalletFactoryV2DeployBase.sol";

/// @title VerifyOmegaAgentWalletFactoryV2 — read-only checks of the v2 agent wallet factory ($OMEGA_DEPLOYMENT).
///        Sends nothing.
contract VerifyOmegaAgentWalletFactoryV2 is OmegaAgentWalletFactoryV2DeployBase {
    function run() external {
        _loadConfig();
        address f = _readFactoryV2(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkFactoryV2(f);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
