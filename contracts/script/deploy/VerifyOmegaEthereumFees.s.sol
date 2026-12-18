// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaEthereumFeesBase} from "./DeployOmegaEthereumFees.s.sol";

/// @title VerifyOmegaEthereumFees — READ-ONLY verification of the Ethereum-side fee contracts. Sends nothing.
///         OMEGA_DEPLOY_CONFIG=deploy/ethereum.config.json OMEGA_DEPLOYMENT=deployments/1-ethereum-fees.json \
///           forge script script/deploy/VerifyOmegaEthereumFees.s.sol --rpc-url <ethereum>
contract VerifyOmegaEthereumFees is OmegaEthereumFeesBase {
    function run() external {
        _loadConfig();
        string memory path = vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output"));
        console2.log("deployment", path);
        _validateEthExternals();
        _checkEth(_readEth(path));
    }
}
