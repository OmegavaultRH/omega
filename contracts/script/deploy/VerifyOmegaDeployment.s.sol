// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";

/// @title VerifyOmegaDeployment — READ-ONLY post-deploy verification. Sends no transaction.
/// @notice Checks code at every address, that the config deployer holds no role anywhere, that every configured
///         multisig holds its role, all one-shot bindings and immutable wiring, the external addresses, a real
///         ML-DSA-65 signature through the deployed verifier, and Poseidon against the circomlib reference value.
///         Prints PASS / FAIL per check and reverts if any check fails.
///
///         OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json OMEGA_DEPLOYMENT=deployments/4663-mainnet.json \
///           forge script script/deploy/VerifyOmegaDeployment.s.sol --rpc-url rh_mainnet
///         (never add --broadcast: there is nothing to broadcast)
contract VerifyOmegaDeployment is OmegaDeployBase {
    function run() external {
        _loadConfig();
        string memory path = vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output"));
        Deployment memory d = _readDeployment(path);
        console2.log("deployment", path);
        _validateUniswap(_a(".external.uniswapV3Factory"), _a(".external.swapRouter02"), _a(".external.weth"));
        _validateLocker(_a(".external.hoodlockLocker"));
        _runAllChecks(d, deployer);
    }
}
