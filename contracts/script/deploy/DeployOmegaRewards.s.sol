// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaEconomicsDeployBase} from "./OmegaEconomicsDeployBase.sol";
import {HoodLockEligibilityAdapter} from "../../src/economics/HoodLockEligibilityAdapter.sol";
import {IRobinhoodLockerView} from "../../src/economics/interfaces/IRobinhoodLockerView.sol";

/// @title DeployOmegaRewards — ADD-ON: the HoodLock eligibility contract for $OMEGA lockers. One transaction,
///        no owner, no roles. Needs tokens.omega (the Pons launch address) in deploy/rewards.config.json.
///
///         Plan for /admin/deploy: node script/deploy/plan.mjs --rewards --config deploy/rewards.config.json \
///           --deployer <any funded address> --core-deployment deployments/4663/omega.json
contract DeployOmegaRewards is OmegaEconomicsDeployBase {
    function run() external returns (address adapter) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        (address locker, address omega, address distributor) = _loadRewards();
        _validateRewards(locker, omega, distributor);
        vm.startBroadcast(deployer);
        adapter = address(new HoodLockEligibilityAdapter(IRobinhoodLockerView(locker), omega));
        vm.stopBroadcast();
        _checkRewards(locker, omega, adapter);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeRewards(adapter, vm.parseJsonString(cfg, ".output"));
        console2.log("HoodLockEligibilityAdapter", adapter);
    }
}
