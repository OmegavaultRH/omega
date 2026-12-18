// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaRelayFeeDeployBase} from "./OmegaRelayFeeDeployBase.sol";

/// @title DeployOmegaRelayFee — ADD-ON deploy of the Omega Relay fee wrapper next to an existing core deployment.
/// @notice One contract creation, nothing else. The wrapper has no roles; `roles.feeOwner` is only checked to differ
///         from the deployer. No core contract is touched and no fee-owner action is needed (BRIDGE_FAST is already
///         in the deployed fee table).
///
///         Simulate only:
///           OMEGA_DEPLOY_CONFIG=deploy/relayfee.config.json forge script script/deploy/DeployOmegaRelayFee.s.sol \
///             --rpc-url rh_mainnet --sender <deployer>
///         Plan for /admin/deploy: node script/deploy/plan.mjs --relayfee --config deploy/relayfee.config.json \
///           --deployer <addr> --core-deployment deployments/4663/omega.json
contract DeployOmegaRelayFee is OmegaRelayFeeDeployBase {
    function run() external returns (address wrapper) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        RCore memory c = _loadCore();
        _role("feeOwner");
        _validateRelayFee(c);

        vm.startBroadcast(deployer);
        wrapper = _deployWrapper(c);
        vm.stopBroadcast();

        _checkRelayFee(c, wrapper);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeRelayFee(c, wrapper, vm.parseJsonString(cfg, ".output"));
        console2.log("OmegaRelayFeeWrapper", wrapper);
    }
}
