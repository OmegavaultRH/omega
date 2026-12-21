// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaRemoteDeployBase} from "./OmegaRemoteDeployBase.sol";

/// @title DeployOmegaRemote — Omega on a chain other than Robinhood Chain (Arbitrum One, OP Mainnet, Ethereum, ...): fee core
///        (payments + privacy sinks, seven fee products), Across fee forwarder to Robinhood Chain, swap router on the chain's
///        Uniswap v3 / v4 / v2, OmegaSwapFeeAdapter (SwapRouter02 proposed), MLDSA65Verifier + the vault factory the chain's
///        per-transaction gas cap allows (vaults.factory). Same contracts and steps as the Base phase (DeployOmegaBase).
/// @notice Every role ends with roles.admin; the deployer holds none. Planned with plan.mjs --remote, signed by the founder
///         on /admin/deploy (docs/multichain/next-chains.md).
///           Simulate: OMEGA_DEPLOY_CONFIG=deploy/arbitrum.config.json forge script \
///             script/deploy/DeployOmegaRemote.s.sol --rpc-url <chain rpc> --sender <deployer>
contract DeployOmegaRemote is OmegaRemoteDeployBase {
    function run() external returns (RemoteDeployment memory d) {
        return _runRemote();
    }
}
