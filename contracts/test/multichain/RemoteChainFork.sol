// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

/// @title RemoteChainFork — selects the remote chain the multichain fork suites run against and reads its addresses from
///        the same deploy configs the deployment plans use (docs/multichain/next-chains.md).
/// @notice OMEGA_REMOTE_CHAIN = base (default) | arbitrum | optimism | ethereum | unichain. RPC: OMEGA_FORK_RPC, else (Base only)
///         OMEGA_BASE_FORK_RPC, else the config's chain.rpc (Base: the base_mainnet endpoint of foundry.toml).
///         Example: OMEGA_FORK=1 OMEGA_REMOTE_CHAIN=arbitrum OMEGA_FORK_RPC=http://127.0.0.1:8742 \
///                    forge test --match-path 'test/multichain/*Fork.t.sol' -vv
abstract contract RemoteChainFork is Test {
    struct RemoteChain {
        string slug;
        string name;
        uint256 chainId;
        string coreConfig; // deploy/<slug>.config.json (Ethereum: deploy/ethereum-core.config.json)
        string privacyConfig; // deploy/privacy.<slug>.config.json
        address weth;
        address usdc;
        address swapRouter02;
        address quoterV2;
        address poolManager;
        address v2Factory;
        address spokePool;
        uint256 txGasCap; // per-transaction gas cap of the chain (2^24 on EIP-7825 chains)
        bool singleTxVaults; // vaults.factory "single": OmegaVaultFactory; else OmegaVaultFactoryStaged
        bool bridgeAdapter; // privacy.shieldedActions.bridgeAdapter
    }

    // Robinhood Chain (4663): Omega payments fee sink (deployments/4663), Across output tokens (packages/chain/src/across.ts).
    address internal constant RH_SINK = 0xb5f35AA91708c4F545b3510ADAeb8b334f443A69;
    address internal constant RH_WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant RH_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant ARBSYS = address(0x64);

    function _remoteSlug() internal view returns (string memory) {
        return vm.envOr("OMEGA_REMOTE_CHAIN", string("base"));
    }

    function _isSlug(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    /// Uniswap QuoterV2 (not part of the deploy config: the tests only use it to compare outputs). docs.uniswap.org
    /// deployment pages; code checked on each chain 2026-12-21.
    function _quoterV2(uint256 chainId) internal pure returns (address) {
        if (chainId == 8453) return 0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a;
        if (chainId == 42161 || chainId == 10 || chainId == 1) return 0x61fFE014bA17989E743c5F6cB21bF9697530B21e;
        // Unichain: Uniswap's own address (developers.uniswap.org), factory() and WETH9() read on chain 2026-12-22.
        if (chainId == 130) return 0x385A5cf5F83e99f7BB2852b6A19C3538b9FA7658;
        revert("no QuoterV2 for this chain");
    }

    /// Reads the configs and forks the chain (block: latest of the RPC).
    function _forkRemote() internal returns (RemoteChain memory c) {
        c.slug = _remoteSlug();
        c.coreConfig = _isSlug(c.slug, "ethereum") ? "deploy/ethereum-core.config.json" : string.concat("deploy/", c.slug, ".config.json");
        c.privacyConfig = string.concat("deploy/privacy.", c.slug, ".config.json");
        string memory j = vm.readFile(c.coreConfig);
        c.chainId = vm.parseJsonUint(j, ".chainId");
        bool isBase = c.chainId == 8453;
        c.name = vm.keyExistsJson(j, ".chain.name") ? vm.parseJsonString(j, ".chain.name") : "Base";
        c.weth = vm.parseJsonAddress(j, ".swapRouter.weth");
        c.usdc = vm.parseJsonAddressArray(j, ".swapRouter.stableAssets")[0];
        c.swapRouter02 = vm.parseJsonAddress(j, ".dex.swapRouter02");
        c.poolManager = vm.parseJsonAddress(j, ".swapRouter.venues[1].address");
        c.v2Factory = vm.parseJsonAddress(j, ".swapRouter.venues[2].address");
        c.spokePool = vm.parseJsonAddress(j, ".fees.acrossSpokePool");
        c.txGasCap = vm.keyExistsJson(j, ".chain.txGasCap") ? vm.parseJsonUint(j, ".chain.txGasCap") : 16_777_216;
        c.singleTxVaults = vm.keyExistsJson(j, ".vaults.factory") && _isSlug(vm.parseJsonString(j, ".vaults.factory"), "single");
        c.bridgeAdapter = vm.parseJsonBool(vm.readFile(c.privacyConfig), ".privacy.shieldedActions.bridgeAdapter");
        c.quoterV2 = _quoterV2(c.chainId);
        string memory rpc = vm.envOr("OMEGA_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) rpc = isBase ? vm.envOr("OMEGA_BASE_FORK_RPC", string("base_mainnet")) : vm.parseJsonString(j, ".chain.rpc");
        ForkBlocks.select(rpc, c.chainId);
        require(block.chainid == c.chainId, "fork chain id differs from the config");
        // Forge's EVM has no ArbOS precompiles: on Arbitrum give 0x64 a stand-in answering arbChainID() (the plan does the
        // same on its fork after checking the live precompile).
        if (c.bridgeAdapter) vm.etch(ARBSYS, abi.encodePacked(hex"61", uint16(block.chainid), hex"60005260206000f3"));
    }
}
