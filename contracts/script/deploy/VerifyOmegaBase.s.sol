// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaRemoteDeployBase} from "./OmegaRemoteDeployBase.sol";

/// @title VerifyOmegaBase — READ-ONLY verification of the Omega core on Base (fees, swaps, privacy core, MLDSA65Verifier +
///        OmegaVaultFactoryStaged; deployment key `vaultFactoryStaged`). Sends nothing. Same checks as VerifyOmegaRemote.
///         OMEGA_DEPLOY_CONFIG=deploy/base.config.json OMEGA_DEPLOYMENT=deployments/8453/omega.json \
///           forge script script/deploy/VerifyOmegaBase.s.sol --rpc-url base_mainnet
contract VerifyOmegaBase is OmegaRemoteDeployBase {
    function run() external {
        _loadConfig();
        string memory path = vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output"));
        console2.log("deployment", path);
        _validateRemoteExternals();
        _checkRemote(_readRemote(path));
    }
}
