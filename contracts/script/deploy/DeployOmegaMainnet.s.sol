// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../src/economics/BurnVerifier.sol";
import {RewardDistributor} from "../../src/economics/RewardDistributor.sol";
import {TeamTreasuryLedger} from "../../src/economics/TeamTreasuryLedger.sol";
import {HoodLockEligibilityAdapter} from "../../src/economics/HoodLockEligibilityAdapter.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {IAllocationSink} from "../../src/economics/interfaces/IAllocationSink.sol";
import {IRobinhoodLockerView} from "../../src/economics/interfaces/IRobinhoodLockerView.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {PoolRegistry} from "../../src/dex/PoolRegistry.sol";
import {MLDSA65Verifier} from "../../src/vault/MLDSA65Verifier.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {PoseidonBytecode} from "../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {WithdrawPQVerifier} from "../../src/privacy/generated/WithdrawPQVerifier.sol";
import {RagequitVerifier} from "../../src/privacy/generated/RagequitVerifier.sol";
import {IPoolPQVerifier} from "../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {noInitialConfig} from "../../src/economics/lib/BuybackInit.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IWithdrawPQVerifier, IRagequitVerifier
} from "../../src/privacy/interfaces/IPoseidon.sol";

/// @title DeployOmegaMainnet — production deployment of the OMEGA contract systems.
/// @notice Config: $OMEGA_DEPLOY_CONFIG (template deploy/mainnet.config.template.json). Nothing is hard-coded.
///
///         Simulate only (no transaction leaves the machine):
///           OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json forge script script/deploy/DeployOmegaMainnet.s.sol \
///             --rpc-url rh_mainnet --sender <deployer>
///         Broadcast: see docs/deployment/mainnet-runbook.md (hardware wallet / keystore only, never a raw key).
///
///         Role model: the deployer is the temporary DEFAULT_ADMIN of each Roles contract only for the duration
///         of this script (one-shot bindings, asset listing, product registration, router proposal). Every role
///         is then granted to the config-provided multisigs and the deployer renounces everything; the script
///         ends with an assertion that the deployer holds no role in any contract.
///
///         Unknown inputs SKIP their part with a message, they are never replaced by a placeholder:
///           - $LOCK and its burn method: BurnVerifier + BuybackExecutor are not deployed and
///             BuybackReserve stays without executor (settlement reverts ExecutorNotBound; fees remain in the
///             FeeCollector, refundable). Deploy them later with DeployOmegaDeferred.s.sol.
///           - $OMEGA: HoodLockEligibilityAdapter is not deployed.
///           - Privacy: PLONK verifiers (universal setup over the public Hermez Powers of Tau; no setup secret).
///             Refused unless privacy.setup pins the published ptau blake2b and the three zkey sha256 values, and the
///             committed verifiers record them and bound every public signal below r (OmegaDeployBase._checkPlonkSetup).
///             Also refused without fees.deploy: every privacy pool is a governed pool (non-zero OmegaFeeConfig).
///           - Shielded actions (ShieldedSwap/Send/BridgeAdapter, ShieldedBatchSwap): only with deploy.privacy and
///             deploy.dex and privacy.shieldedActions.deploy; their external dependencies (ERC-5564 announcer,
///             L2GatewayRouter, ArbSys) are probed before the first transaction. No owner, no roles, no handoff.
///           - Uniswap v4 hook (OmegaProtectedLPHook / OmegaProtectedLiquidityRouter): never deployed here
///             (design PoC tested only against a mock PoolManager).
contract DeployOmegaMainnet is OmegaDeployBase {
    Deployment internal d;
    string[] internal skipped;

    function run() external returns (Deployment memory) {
        _loadConfig();
        if (msg.sender != deployer) {
            console2.log("msg.sender", msg.sender);
            revert Config("msg.sender != config.deployer: pass --sender <config.deployer> with --ledger / --account");
        }
        _validateExternals();

        vm.startBroadcast(deployer);
        if (_flag(".deploy.economics")) _deployEconomics();
        if (_feesWanted()) d = _deployFeeContracts(d);
        if (_wrappersWanted()) d = _deployFeeWrappers(d);
        if (_flag(".deploy.vaults")) _deployVaults();
        if (_flag(".deploy.dex")) _deployDex();
        if (_universalWanted()) d = _deployUniversal(d);
        if (_flag(".deploy.privacy")) _deployPrivacy();
        if (_flag(".deploy.privacy") && _shieldedWanted()) d = _deployShieldedContracts(d);
        _handoffAll();
        vm.stopBroadcast();

        _assertDeployerHasNoRole();
        _runAllChecks(d, deployer);
        _writeDeployment(d, vm.parseJsonString(cfg, ".output"));
        _logSummary();
        return d;
    }

    // =============================================================== validation

    function _validateExternals() internal {
        address factory = _a(".external.uniswapV3Factory");
        address router = _a(".external.swapRouter02");
        address weth = _a(".external.weth");
        _validateUniswap(factory, router, weth);
        _validateLocker(_a(".external.hoodlockLocker"));
        address[] memory erc20s = vm.parseJsonAddressArray(cfg, ".economics.erc20FeeAssets");
        for (uint256 i = 0; i < erc20s.length; ++i) _validateErc20(erc20s[i], "erc20FeeAsset");
        address sv = _a(".external.v4StateView");
        if (sv != address(0)) _requireCode(sv, "v4StateView");
        if (_flag(".deploy.dex") && !_flag(".deploy.economics")) {
            revert Config("deploy.dex requires deploy.economics in the same run (product registration needs the FeeCollector)");
        }
        if (_flag(".deploy.privacy")) {
            _checkPlonkSetup(true);
            // PrivacyPoolRegistry requires a non-zero OmegaFeeConfig: with none, anyone could create pools with a
            // vetting-fee sink of their choice.
            if (!_feesWanted()) revert Config("deploy.privacy requires fees.deploy (OmegaFeeConfig + privacy OmegaFeeSink) in the same run");
        }
        if (_shieldedWanted()) {
            if (!_flag(".deploy.privacy")) revert Config("privacy.shieldedActions.deploy requires deploy.privacy (PrivacyPoolRegistry) in the same run");
            if (!_flag(".deploy.dex")) revert Config("privacy.shieldedActions.deploy requires deploy.dex (OmegaSwapFeeAdapter) in the same run");
            _validateShieldedExternals();
        }
        if (_universalWanted()) {
            if (!_flag(".deploy.dex") || !_feesWanted()) {
                revert Config("dex.universal.deploy requires deploy.dex and fees.deploy in the same run (FeeCollector product + OmegaFeeConfig)");
            }
            _validateUniversalExternals();
        } else {
            skipped.push("SKIPPED OmegaUniversalSwapAdapter: dex.universal.deploy is false; only the legacy single-pool swap path exists.");
        }
        // Validate every role address up front so a typo fails before the first transaction.
        string[16] memory names = [
            "admin", "assetManager", "productManager", "pauser", "rootPublisher", "rootGuardian", "policyAdmin",
            "teamOperator", "marketManager", "buybackGuardian", "routerManager", "routerGuardian", "poolVerifier",
            "listingGuardian", "privacyAdmin", "privacyGuardian"
        ];
        for (uint256 i = 0; i < names.length; ++i) _role(names[i]);
        if (_feesWanted()) {
            if (!_flag(".deploy.economics")) revert Config("fees.deploy requires deploy.economics in the same run (FeeCollector products)");
            _role("feeOwner");
            _role("feeGuardian");
            string[13] memory fp = _feeProductNames();
            for (uint256 i = 0; i < fp.length; ++i) _startingFee(fp[i]);
            if (_wrappersWanted()) {
                _validateWrapperExternals();
            } else {
                skipped.push("SKIPPED fee wrappers (Across / official bridge / sends): fees.wrappers.deploy is false or absent; those products take no Omega fee on chain.");
            }
        } else {
            skipped.push("SKIPPED OmegaFeeConfig / OmegaFeeSinks: fees.deploy is false; pools and shielded actions take no governed fee.");
        }
    }

    function _lockKnown() internal view returns (bool ok, BurnVerifier.BurnMethod method) {
        address lock = _a(".tokens.lock");
        string memory m = vm.parseJsonString(cfg, ".tokens.lockBurnMethod");
        if (lock == address(0)) return (false, method);
        if (keccak256(bytes(m)) == keccak256("SupplyReducingBurn")) return (true, BurnVerifier.BurnMethod.SupplyReducingBurn);
        if (keccak256(bytes(m)) == keccak256("IrrecoverableTransfer")) {
            return (true, BurnVerifier.BurnMethod.IrrecoverableTransfer);
        }
        revert Config("tokens.lock is set but tokens.lockBurnMethod is not SupplyReducingBurn / IrrecoverableTransfer");
    }

    // =============================================================== economics

    function _deployEconomics() internal {
        AssetRegistry registry = new AssetRegistry(deployer);
        FeeCollector collector = new FeeCollector(deployer, registry);
        BuybackReserve reserve = new BuybackReserve(deployer);
        RewardDistributor distributor = new RewardDistributor(
            deployer,
            _u(".economics.challengeWindow"),
            _u(".economics.epochOrigin"),
            _u(".economics.epochLength"),
            uint64(_u(".economics.unclaimedExpiry"))
        );
        TeamTreasuryLedger team = new TeamTreasuryLedger(deployer, _u(".economics.teamTimelock"));
        RevenueRouter router = new RevenueRouter(
            collector,
            IAllocationSink(address(reserve)),
            IAllocationSink(address(distributor)),
            IAllocationSink(address(team)),
            _u(".economics.settlementDelay")
        );
        d.assetRegistry = address(registry);
        d.feeCollector = address(collector);
        d.buybackReserve = address(reserve);
        d.rewardDistributor = address(distributor);
        d.teamTreasuryLedger = address(team);
        d.revenueRouter = address(router);

        // One-shot, irrevocable bindings.
        collector.bindRouter(address(router));
        reserve.bindRouter(address(router));
        distributor.bindRouter(address(router));
        team.bindRouter(address(router));

        // Fee assets (temporary ASSET_MANAGER_ROLE, renounced right after).
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), deployer);
        uint16 flags = uint16(_u(".economics.feeAssetFlags"));
        if (_flag(".economics.listNative")) registry.listAsset(Economics.NATIVE, AssetRegistry.TokenClass.Native, flags);
        address[] memory erc20s = vm.parseJsonAddressArray(cfg, ".economics.erc20FeeAssets");
        for (uint256 i = 0; i < erc20s.length; ++i) {
            registry.listAsset(erc20s[i], AssetRegistry.TokenClass.StandardERC20, flags);
        }
        registry.renounceRole(registry.ASSET_MANAGER_ROLE());
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), _role("assetManager"));

        collector.grantRole(collector.PAUSER_ROLE(), _role("pauser"));
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), _role("productManager"));

        // Root guardian first (bootstrap rule RT-05), then publisher and policy admin.
        distributor.grantRole(distributor.ROOT_GUARDIAN_ROLE(), _role("rootGuardian"));
        distributor.grantRole(distributor.ROOT_PUBLISHER_ROLE(), _role("rootPublisher"));
        distributor.grantRole(distributor.POLICY_ADMIN_ROLE(), _role("policyAdmin"));

        team.grantRole(team.TEAM_OPERATOR_ROLE(), _role("teamOperator"));
        address dest = _a(".economics.teamDestination");
        if (dest != address(0)) {
            if (dest == deployer) revert Config("economics.teamDestination equals the deployer");
            team.proposeDestination(dest, vm.parseJsonBytes32(cfg, ".economics.teamDisclosureHash"));
        } else {
            skipped.push("TeamTreasuryLedger destination not proposed (economics.teamDestination is zero): admin multisig proposes it later");
        }

        (bool lockKnown, BurnVerifier.BurnMethod method) = _lockKnown();
        if (lockKnown) {
            _deployBuyback(method);
            reserve.bindExecutor(d.buybackExecutor);
        } else {
            skipped.push(
                "SKIPPED BurnVerifier + BuybackExecutor: $LOCK token / burn method not set. BuybackReserve has no executor, so RevenueRouter.settle reverts ExecutorNotBound and fees stay (refundable) in the FeeCollector until DeployOmegaDeferred.s.sol runs and the admin multisig calls BuybackReserve.bindExecutor."
            );
        }

        address omega = _a(".tokens.omega");
        if (omega != address(0)) {
            _validateErc20(omega, "tokens.omega");
            d.eligibilityAdapter = address(
                new HoodLockEligibilityAdapter(IRobinhoodLockerView(_a(".external.hoodlockLocker")), omega)
            );
        } else {
            skipped.push("SKIPPED HoodLockEligibilityAdapter: $OMEGA token address not set.");
        }
    }

    /// @dev Requires the deployer to still be DEFAULT_ADMIN of the BurnVerifier it creates here.
    function _deployBuyback(BurnVerifier.BurnMethod method) internal {
        address lock = _a(".tokens.lock");
        _validateErc20(lock, "tokens.lock");
        address weth = _a(".external.weth");
        if (lock == weth) revert Config("tokens.lock equals weth");
        BurnVerifier bv = new BurnVerifier(deployer, lock, method);
        BuybackExecutor x = new BuybackExecutor(
            deployer,
            AssetRegistry(d.assetRegistry),
            BuybackReserve(payable(d.buybackReserve)),
            bv,
            lock,
            _u(".economics.maxSlippageBps"),
            _a(".external.uniswapV3Factory"),
            weth,
            _u(".economics.buybackConfigDelay"),
            noInitialConfig()
        );
        bv.bindExecutor(address(x));
        x.grantRole(x.BUYBACK_GUARDIAN_ROLE(), _role("buybackGuardian"));
        x.grantRole(x.MARKET_MANAGER_ROLE(), _role("marketManager"));
        d.burnVerifier = address(bv);
        d.buybackExecutor = address(x);
    }

    // =============================================================== vaults

    function _deployVaults() internal {
        MLDSA65Verifier verifier = new MLDSA65Verifier();
        OmegaVaultFactory factory = new OmegaVaultFactory(IPQVerifier(address(verifier)));
        d.mldsaVerifier = address(verifier);
        d.vaultFactory = address(factory);
        skipped.push("SKIPPED StylusMLDSAVerifier: Stylus activation paused on 4663; the Solidity verifier is used.");
    }

    // =============================================================== dex

    function _deployDex() internal {
        FeeCollector collector = FeeCollector(payable(d.feeCollector));
        bytes32 productId = keccak256(bytes(vm.parseJsonString(cfg, ".dex.productName")));
        OmegaSwapFeeAdapter adapter = new OmegaSwapFeeAdapter(
            deployer, collector, productId, uint16(_u(".dex.feeBps")), uint64(_u(".dex.routerDelay"))
        );
        d.swapFeeAdapter = address(adapter);

        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), deployer);
        collector.registerProduct(productId, address(adapter), vm.parseJsonBytes32(cfg, ".dex.productMetadataHash"));
        collector.renounceRole(collector.PRODUCT_MANAGER_ROLE());

        // Start the router timelock now; anyone can call enableRouter after dex.routerDelay.
        adapter.grantRole(adapter.ROUTER_MANAGER_ROLE(), deployer);
        adapter.proposeRouter(_a(".external.swapRouter02"));
        adapter.renounceRole(adapter.ROUTER_MANAGER_ROLE());
        adapter.grantRole(adapter.ROUTER_MANAGER_ROLE(), _role("routerManager"));
        adapter.grantRole(adapter.ROUTER_GUARDIAN_ROLE(), _role("routerGuardian"));

        address sv = _a(".external.v4StateView");
        PoolRegistry pr = new PoolRegistry(
            deployer,
            AssetRegistry(d.assetRegistry),
            _a(".external.uniswapV3Factory"),
            sv,
            uint16(_u(".dex.maxCreatorFeeBps")),
            uint64(_u(".dex.verifyDelay")),
            uint64(_u(".dex.listingCooldown"))
        );
        pr.grantRole(pr.VERIFIER_ROLE(), _role("poolVerifier"));
        pr.grantRole(pr.LISTING_GUARDIAN_ROLE(), _role("listingGuardian"));
        d.poolRegistry = address(pr);
        if (sv == address(0)) skipped.push("PoolRegistry: v4 venue disabled (external.v4StateView is zero).");
        skipped.push(
            "SKIPPED OmegaProtectedLPHook / OmegaProtectedLiquidityRouter: design PoC, tested only against a mock PoolManager; not a production deployment."
        );
    }

    // =============================================================== privacy

    function _deployPrivacy() internal {
        // WithdrawVerifier / WithdrawPQVerifier / RagequitVerifier: PLONK over the public Hermez ptau (checked in
        // _validateExternals); deterministic, no setup secret.
        if (d.feeConfig == address(0) || d.privacyFeeSink == address(0)) revert Config("privacy needs the OmegaFeeConfig and the privacy OmegaFeeSink (fees.deploy)");
        WithdrawVerifier v = new WithdrawVerifier();
        WithdrawPQVerifier pqv = new WithdrawPQVerifier();
        RagequitVerifier rqv = new RagequitVerifier(); // circuit revision 2 (red team RT2-P-07)
        // QuantumAuth pools verify the per-note ML-DSA-65 spend authorization with the same verifier as the vaults.
        address mldsa = d.mldsaVerifier != address(0) ? d.mldsaVerifier : address(new MLDSA65Verifier());
        address h1 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1);
        address h2 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2);
        address h3 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3);
        PrivacyPoolRegistry r = new PrivacyPoolRegistry(
            _role("privacyAdmin"),
            _role("privacyGuardian"),
            AssetRegistry(d.assetRegistry), // zero if economics is not deployed: internal policy only
            IWithdrawVerifier(address(v)), IRagequitVerifier(address(rqv)),
            IPoseidon1(h1),
            IPoseidon2(h2),
            IPoseidon3(h3),
            IWithdrawPQVerifier(address(pqv)),
            IPoolPQVerifier(mldsa),
            d.feeConfig, // governed deposit fee for every pool (never zero: required by the registry)
            d.privacyFeeSink
        );
        d.withdrawVerifier = address(v);
        d.withdrawPQVerifier = address(pqv);
        d.ragequitVerifier = address(rqv);
        d.pqAuthVerifier = mldsa;
        d.quantumPoolFactory = address(r.QUANTUM_FACTORY());
        d.poseidon1 = h1;
        d.poseidon2 = h2;
        d.poseidon3 = h3;
        d.privacyPoolRegistry = address(r);
        d.privacyPoolFactory = address(r.FACTORY());
        if (!_shieldedWanted()) {
            skipped.push("SKIPPED shielded-action contracts: privacy.shieldedActions.deploy is false.");
        }
        skipped.push(
            "PrivacyPoolRegistry: no asset policy set (admin is the privacy multisig from the start); it must call setAssetPolicy before any pool can be created."
        );
    }

    // =============================================================== handoff

    function _handoff(address target) internal {
        if (target == address(0)) return;
        address admin = _role("admin");
        Roles(target).grantRole(bytes32(0), admin);
        Roles(target).renounceRole(bytes32(0));
    }

    function _handoffAll() internal {
        _handoff(d.assetRegistry);
        _handoff(d.feeCollector);
        _handoff(d.buybackReserve);
        _handoff(d.rewardDistributor);
        _handoff(d.teamTreasuryLedger);
        _handoff(d.burnVerifier);
        _handoff(d.buybackExecutor);
        _handoff(d.swapFeeAdapter);
        _handoff(d.poolRegistry);
        _handoff(d.universalSwapAdapter);
    }

    function _assertDeployerHasNoRole() internal view {
        address[10] memory rc = [
            d.assetRegistry,
            d.feeCollector,
            d.buybackReserve,
            d.rewardDistributor,
            d.teamTreasuryLedger,
            d.burnVerifier,
            d.buybackExecutor,
            d.swapFeeAdapter,
            d.poolRegistry,
            d.universalSwapAdapter
        ];
        bytes32[11] memory roles = [
            bytes32(0),
            keccak256("ASSET_MANAGER_ROLE"),
            keccak256("PRODUCT_MANAGER_ROLE"),
            keccak256("PAUSER_ROLE"),
            keccak256("ROOT_PUBLISHER_ROLE"),
            keccak256("ROOT_GUARDIAN_ROLE"),
            keccak256("POLICY_ADMIN_ROLE"),
            keccak256("TEAM_OPERATOR_ROLE"),
            keccak256("KEEPER_ROLE"),
            keccak256("MARKET_MANAGER_ROLE"),
            keccak256("BUYBACK_GUARDIAN_ROLE")
        ];
        bytes32[6] memory more = [
            keccak256("ROUTER_MANAGER_ROLE"),
            keccak256("ROUTER_GUARDIAN_ROLE"),
            keccak256("VENUE_MANAGER_ROLE"),
            keccak256("VENUE_GUARDIAN_ROLE"),
            keccak256("VERIFIER_ROLE"),
            keccak256("LISTING_GUARDIAN_ROLE")
        ];
        for (uint256 i = 0; i < rc.length; ++i) {
            if (rc[i] == address(0)) continue;
            for (uint256 k = 0; k < roles.length; ++k) {
                if (Roles(rc[i]).hasRole(roles[k], deployer)) revert DeployerStillHoldsRole(rc[i], roles[k]);
            }
            for (uint256 k = 0; k < more.length; ++k) {
                if (Roles(rc[i]).hasRole(more[k], deployer)) revert DeployerStillHoldsRole(rc[i], more[k]);
            }
        }
        address[4] memory shielded =
            [d.shieldedSwapAdapter, d.shieldedSendAdapter, d.shieldedBridgeAdapter, d.shieldedBatchSwap];
        for (uint256 i = 0; i < shielded.length; ++i) {
            if (shielded[i] != address(0) && _hasAdminSurface(shielded[i])) revert DeployerStillHoldsRole(shielded[i], bytes32(0));
        }
        if (d.feeConfig != address(0)) {
            OmegaFeeConfig fc = OmegaFeeConfig(d.feeConfig);
            if (fc.owner() == deployer || fc.pendingOwner() == deployer || fc.guardian() == deployer) {
                revert DeployerStillHoldsRole(d.feeConfig, bytes32(0));
            }
        }
        if (d.privacyPoolRegistry != address(0)) {
            PrivacyPoolRegistry r = PrivacyPoolRegistry(d.privacyPoolRegistry);
            if (r.admin() == deployer || r.pendingAdmin() == deployer || r.guardian() == deployer) {
                revert DeployerStillHoldsRole(address(r), bytes32(0));
            }
        }
        console2.log("ASSERTED: deployer holds no role in any deployed contract");
    }

    function _logSummary() internal view {
        console2.log("---- deployed ----");
        console2.log("AssetRegistry", d.assetRegistry);
        console2.log("FeeCollector", d.feeCollector);
        console2.log("RevenueRouter", d.revenueRouter);
        console2.log("BuybackReserve", d.buybackReserve);
        console2.log("RewardDistributor", d.rewardDistributor);
        console2.log("TeamTreasuryLedger", d.teamTreasuryLedger);
        console2.log("BurnVerifier", d.burnVerifier);
        console2.log("BuybackExecutor", d.buybackExecutor);
        console2.log("HoodLockEligibilityAdapter", d.eligibilityAdapter);
        console2.log("MLDSA65Verifier", d.mldsaVerifier);
        console2.log("OmegaVaultFactory", d.vaultFactory);
        console2.log("OmegaSwapFeeAdapter", d.swapFeeAdapter);
        console2.log("PoolRegistry", d.poolRegistry);
        console2.log("WithdrawVerifier", d.withdrawVerifier);
        console2.log("Poseidon1", d.poseidon1);
        console2.log("Poseidon2", d.poseidon2);
        console2.log("Poseidon3", d.poseidon3);
        console2.log("PrivacyPoolRegistry", d.privacyPoolRegistry);
        console2.log("PrivacyPoolFactory", d.privacyPoolFactory);
        console2.log("WithdrawPQVerifier", d.withdrawPQVerifier);
        console2.log("RagequitVerifier", d.ragequitVerifier);
        console2.log("PQ auth verifier", d.pqAuthVerifier);
        console2.log("QuantumPrivacyPoolFactory", d.quantumPoolFactory);
        console2.log("ShieldedSwapAdapter", d.shieldedSwapAdapter);
        console2.log("ShieldedSendAdapter", d.shieldedSendAdapter);
        console2.log("ShieldedBridgeAdapter", d.shieldedBridgeAdapter);
        console2.log("ShieldedBatchSwap", d.shieldedBatchSwap);
        console2.log("OmegaFeeConfig", d.feeConfig);
        console2.log("OmegaFeeSink (privacy)", d.privacyFeeSink);
        console2.log("OmegaFeeSink (bridge)", d.bridgeFeeSink);
        console2.log("OmegaUniversalSwapAdapter", d.universalSwapAdapter);
        console2.log("OmegaPonsV2Venue", d.ponsV2Venue);
        console2.log("OmegaFeeSink (payments)", d.paymentsFeeSink);
        console2.log("OmegaAcrossFeeWrapper", d.acrossFeeWrapper);
        console2.log("OmegaCanonicalWithdrawFeeWrapper", d.canonicalWithdrawFeeWrapper);
        console2.log("OmegaTransferFeeRouter", d.transferFeeRouter);
        console2.log("---- skipped / pending ----");
        for (uint256 i = 0; i < skipped.length; ++i) console2.log(skipped[i]);
    }
}
