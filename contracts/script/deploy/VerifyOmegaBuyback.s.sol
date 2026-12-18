// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaEconomicsDeployBase} from "./OmegaEconomicsDeployBase.sol";

/// @title VerifyOmegaBuyback — read-only checks of the buyback add-on ($OMEGA_DEPLOYMENT, written by DeployOmegaBuyback)
///        against its config and the core deployment. Sends nothing.
contract VerifyOmegaBuyback is OmegaEconomicsDeployBase {
    function run() external {
        _loadConfig();
        (ECore memory c, MarketCfg[] memory m) = _loadBuyback();
        (address bv, address adapter, address x) = _readBuyback(vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output")));
        _checkBuyback(c, m, bv, adapter, x);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }
}
