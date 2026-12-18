// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaVaultFactoryV2DeployBase} from "./OmegaVaultFactoryV2DeployBase.sol";

/// @title DeployOmegaVaultFactoryV2 — ADD-ON: one OmegaVaultFactory creation (vaults with recovery delay "None" allowed).
/// @notice Plan for /admin/deploy: node script/deploy/plan.mjs --vaultfactory --config deploy/vaultfactory.config.json \
///           --deployer <addr> --core-deployment deployments/4663/omega.json
contract DeployOmegaVaultFactoryV2 is OmegaVaultFactoryV2DeployBase {
    function run() external returns (address factory) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        VCore memory c = _loadCore();
        _validateCore(c);

        vm.startBroadcast(deployer);
        factory = _deployFactory(c);
        vm.stopBroadcast();

        _checkFactory(c, factory);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeFactory(c, factory, vm.parseJsonString(cfg, ".output"));
        console2.log("OmegaVaultFactory v2", factory);
    }
}
