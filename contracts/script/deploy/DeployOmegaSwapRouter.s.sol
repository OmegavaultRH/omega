// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaSwapRouterDeployBase} from "./OmegaSwapRouterDeployBase.sol";

/// @title DeployOmegaSwapRouter — ADD-ON deploy of OmegaSwapRouter next to an existing core deployment.
/// @notice One contract creation (which also creates the router's OmegaPonsV2Venue), nothing else. No core contract is
///         touched and no founder action is needed: SWAP_STANDARD / SWAP_STABLE are already in the deployed fee table and
///         the payments OmegaFeeSink is already the active FeeCollector adapter of its product.
///
///         Simulate only:
///           OMEGA_DEPLOY_CONFIG=deploy/swaprouter.config.json forge script script/deploy/DeployOmegaSwapRouter.s.sol \
///             --rpc-url rh_mainnet --sender <deployer>
///         Plan for /admin/deploy: node script/deploy/plan.mjs --swaprouter --config deploy/swaprouter.config.json \
///           --deployer <addr> --core-deployment deployments/4663/omega.json
contract DeployOmegaSwapRouter is OmegaSwapRouterDeployBase {
    function run() external returns (address router) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        SCore memory c = _loadCore();
        _role("feeOwner");
        _validateSwapRouter(c);

        vm.startBroadcast(deployer);
        router = _deployRouter(c);
        vm.stopBroadcast();

        _checkSwapRouter(c, router);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeSwapRouter(c, router, vm.parseJsonString(cfg, ".output"));
        console2.log("OmegaSwapRouter", router);
    }
}
