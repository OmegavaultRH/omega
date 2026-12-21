// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaAgentWalletFactoryV2DeployBase} from "./OmegaAgentWalletFactoryV2DeployBase.sol";

/// @title DeployOmegaAgentWalletFactoryV2 — ADD-ON: one OmegaAgentWalletFactoryV2 creation (agent wallets v2: rolling
///        spend limits, owner-approved requests above the caps, SpokePool and privacy-pool rules).
/// @notice Plan for /admin/deploy: node script/deploy/plan.mjs --agentwallet --config deploy/agentwalletv2.4663.config.json \
///           --deployer <addr>   (Base: --config deploy/agentwalletv2.8453.config.json --rpc https://mainnet.base.org)
contract DeployOmegaAgentWalletFactoryV2 is OmegaAgentWalletFactoryV2DeployBase {
    function run() external returns (address factory) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");

        vm.startBroadcast(deployer);
        factory = _deployFactoryV2();
        vm.stopBroadcast();

        _checkFactoryV2(factory);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeFactoryV2(factory, vm.parseJsonString(cfg, ".output"));
        console2.log("OmegaAgentWalletFactoryV2", factory);
    }
}
