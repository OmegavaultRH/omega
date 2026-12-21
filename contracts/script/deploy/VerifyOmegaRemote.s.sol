// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaRemoteDeployBase} from "./OmegaRemoteDeployBase.sol";

/// @title VerifyOmegaRemote — READ-ONLY verification of the Omega core on a remote chain (fees, swaps, privacy core,
///        MLDSA65Verifier + vault factory). Sends nothing.
///         OMEGA_DEPLOY_CONFIG=deploy/arbitrum.config.json OMEGA_DEPLOYMENT=deployments/42161/omega.json \
///           forge script script/deploy/VerifyOmegaRemote.s.sol --rpc-url <chain rpc>
contract VerifyOmegaRemote is OmegaRemoteDeployBase {
    function run() external {
        _loadConfig();
        string memory path = vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output"));
        console2.log("deployment", path);
        _validateRemoteExternals();
        _checkRemote(_readRemote(path));
    }
}
