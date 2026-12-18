// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaXChainDeployBase} from "./OmegaXChainDeployBase.sol";

/// @title DeployOmegaXChain — ADD-ON deploy of Omega's own cross-chain endpoint next to an existing core deployment.
/// @notice One contract creation, nothing else: OmegaXChainEndpointL2 on Robinhood Chain (deploy/xchain.config.json) or
///         OmegaXChainEndpointL1 on Ethereum (deploy/xchain.ethereum.config.json). Owner and guardian are set in the
///         constructor (roles.xchainOwner / roles.xchainGuardian): the deployer never holds a role. No core contract is
///         touched; the founder's follow-ups (add the BRIDGE_XCHAIN fee, propose the peer) are printed as multisig
///         actions and listed by plan.mjs.
///
///         Simulate only:
///           OMEGA_DEPLOY_CONFIG=deploy/xchain.config.json forge script script/deploy/DeployOmegaXChain.s.sol \
///             --rpc-url rh_mainnet --sender <deployer>
///         Plan for /admin/deploy: node script/deploy/plan.mjs --xchain --config deploy/xchain.config.json --deployer <addr>
contract DeployOmegaXChain is OmegaXChainDeployBase {
    function run() external returns (address endpoint) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        _side();
        XCore memory c = _loadCore();
        _role("xchainOwner");
        _role("xchainGuardian");
        _validateXChain(c);

        vm.startBroadcast(deployer);
        endpoint = _deployEndpoint(c);
        vm.stopBroadcast();

        _checkXChain(c, endpoint);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
        _writeXChain(c, endpoint, vm.parseJsonString(cfg, ".output"));
        _logFollowUps(c, endpoint);
        console2.log(c.child ? "OmegaXChainEndpointL2" : "OmegaXChainEndpointL1", endpoint);
    }
}
