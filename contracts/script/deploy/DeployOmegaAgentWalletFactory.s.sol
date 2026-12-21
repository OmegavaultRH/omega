// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaAgentWalletFactoryDeployBase} from "./OmegaAgentWalletFactoryDeployBase.sol";

/// @title DeployOmegaAgentWalletFactory — ADD-ON: one OmegaAgentWalletFactory creation (agent wallets with spend caps).
/// @notice Plan for /admin/deploy: node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.4663.config.json \
///           --deployer <addr>   (Base: --config deploy/agentwallet.8453.config.json --rpc https://mainnet.base.org)
contract DeployOmegaAgentWalletFactory is OmegaAgentWalletFactoryDeployBase {
    function run() external returns (address factory) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");

        vm.startBroadcast(deployer);
        factory = _deployFactory();
        vm.stopBroadcast();

        _checkFactory(factory);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeFactory(factory, vm.parseJsonString(cfg, ".output"));
        console2.log("OmegaAgentWalletFactory", factory);
    }
}
