// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaEconomicsDeployBase} from "./OmegaEconomicsDeployBase.sol";

/// @title DeployOmegaBuyback — ADD-ON: the $LOCK buyback and burn next to the deployed core economics.
/// @notice Transactions from roles.admin (the BuybackReserve admin): grow the $LOCK pool oracle when it is shorter
///         than the TWAP window (RT6-E-01, Uniswap increaseObservationCardinalityNext), BurnVerifier, OmegaV3BuybackAdapter,
///         BuybackExecutor (roles, markets and caps in its constructor), BurnVerifier.bindExecutor,
///         BuybackReserve.bindExecutor. After the last one the deployed RevenueRouter settles 40/50/10.
///
///         Simulate only:
///           OMEGA_DEPLOY_CONFIG=deploy/economics.config.json forge script script/deploy/DeployOmegaBuyback.s.sol \
///             --rpc-url rh_mainnet --sender <roles.admin>
///         Plan for /admin/deploy: node script/deploy/plan.mjs --economics --config deploy/economics.config.json \
///           --deployer <roles.admin> --core-deployment deployments/4663/omega.json
contract DeployOmegaBuyback is OmegaEconomicsDeployBase {
    function run() external returns (address bv, address adapter, address x) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        (ECore memory c, MarketCfg[] memory m) = _loadBuyback();
        _validateBuyback(c, m);
        (bv, adapter, x) = _deployBuyback(c, m);
        _checkBuyback(c, m, bv, adapter, x);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeBuyback(bv, adapter, x, vm.parseJsonString(cfg, ".output"));
        console2.log("BurnVerifier", bv);
        console2.log("OmegaV3BuybackAdapter", adapter);
        console2.log("BuybackExecutor", x);
    }
}
