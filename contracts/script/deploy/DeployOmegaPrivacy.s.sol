// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaPrivacyDeployBase} from "./OmegaPrivacyDeployBase.sol";

/// @title DeployOmegaPrivacy — ADD-ON deploy of the privacy pools and shielded actions next to an existing core
///        deployment (OmegaPrivacyDeployBase). No core contract is touched. The founder's follow-up (acceptAdmin on the
///        registry) is printed as a multisig action and listed by plan.mjs.
///
///         Plan for /admin/deploy (forks the chain, runs this script twice, writes the plan; never broadcasts to a
///         real network):
///           node script/deploy/plan.mjs --privacy --config deploy/privacy.config.json --deployer <addr> \
///             --core-deployment deployments/4663/omega.json
contract DeployOmegaPrivacy is OmegaPrivacyDeployBase {
    function run() external returns (address registry) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        PCore memory c = _loadCore();
        _loadVerifiers();
        _validatePrivacy(c);

        vm.startBroadcast(deployer);
        PAddon memory a = _deployPrivacyAddon(c);
        vm.stopBroadcast();

        _checkPrivacyAddon(c, a);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writePrivacy(a, vm.parseJsonString(cfg, ".output"));
        _logFollowUps(c, a);
        console2.log("PrivacyPoolRegistry", a.registry);
        return a.registry;
    }
}
