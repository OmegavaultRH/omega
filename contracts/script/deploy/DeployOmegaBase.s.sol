// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaRemoteDeployBase} from "./OmegaRemoteDeployBase.sol";

/// @title DeployOmegaBase — Omega on Base: fee core (payments + privacy sinks, seven fee products), Across fee forwarder to
///        Robinhood Chain, swap router, OmegaSwapFeeAdapter (SwapRouter02 proposed), MLDSA65Verifier + OmegaVaultFactoryStaged.
/// @notice The remote-chain phase (OmegaRemoteDeployBase, also DeployOmegaRemote.s.sol) under the name the Base plan was
///         made and signed with (plan.mjs --base; deployments/8453). Every role ends with roles.admin; the deployer holds
///         none. Signed by the founder on /admin/deploy.
///           Simulate: OMEGA_DEPLOY_CONFIG=deploy/base.config.json forge script \
///             script/deploy/DeployOmegaBase.s.sol --rpc-url base_mainnet --sender <deployer>
contract DeployOmegaBase is OmegaRemoteDeployBase {
    function run() external returns (RemoteDeployment memory d) {
        return _runRemote();
    }
}
