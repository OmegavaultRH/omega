// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaSwapRouter} from "../../src/dex/OmegaSwapRouter.sol";
import {OmegaAcrossFeeForwarder, IFeeCollectorRelease} from "../../src/fees/OmegaAcrossFeeForwarder.sol";
import {IAcrossSpokePoolV3} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {MLDSA65Verifier} from "../../src/vault/MLDSA65Verifier.sol";
import {OmegaVaultFactoryStaged} from "../../src/vault/OmegaVaultFactoryStaged.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";

/// @title OmegaRemoteDeployBase — config, external probes and checks of Omega on a chain other than Robinhood Chain (a
///        "remote chain": Base, Arbitrum One, OP Mainnet, Ethereum, ...): swaps (docs/multichain/base-swaps-plan.md), the
///        core the privacy add-on needs and the quantum-resistant vaults (docs/multichain/base-vaults-privacy.md,
///        docs/multichain/next-chains.md). Written for Base first; every chain-specific value now comes from the config.
/// @notice Founder decisions 2026-12-21: fees are collected on the remote chain and bridged to
///         Robinhood Chain over Across (the 40 / 50 / 10 split runs there only); every admin role is held by roles.admin
///         (the founder wallet).
///         Per-chain config (deploy/<chain>.config.json), all optional for Base (deploy/base.config.json predates them and
///         keeps its defaults, so the Base plan is unchanged):
///           chain.name            label in check lines and notes (default "Base" on 8453)
///           chain.slug            file stem of the privacy add-on config, deploy/privacy.<slug>.config.json (default "base")
///           chain.coreRecord      deployments record the add-on reads (default deployments/<chainId>/omega.json)
///           chain.txGasCap        per-transaction gas cap measured with eth_estimateGas (default 2^24, EIP-7825); the
///                                 plan generator re-measures it on the live RPC and refuses a config that disagrees
///           vaults.factory        "staged" (OmegaVaultFactoryStaged, two transactions; default) or "single"
///                                 (OmegaVaultFactory as on Robinhood Chain, one ~18.6M-gas transaction; only where
///                                 chain.txGasCap >= 24M)
abstract contract OmegaRemoteDeployBase is OmegaDeployBase {
    bytes32 internal constant STD = keccak256("SWAP_STANDARD");
    bytes32 internal constant STABLE = keccak256("SWAP_STABLE");
    bytes32 internal constant ADMIN = bytes32(0);
    uint256 internal constant EIP7825_TX_GAS_CAP = 16_777_216;
    /// A one-transaction vault creation (two ML-DSA-65 possession checks) needs ~18.6M gas: "single" needs headroom.
    uint256 internal constant SINGLE_TX_VAULT_MIN_CAP = 24_000_000;

    struct RemoteDeployment {
        address assetRegistry;
        address feeCollector;
        address paymentsFeeSink;
        address feeConfig;
        address feeForwarder;
        address swapRouter;
        address privacyFeeSink;
        address swapFeeAdapter;
        address mldsaVerifier;
        address vaultFactoryStaged; // vaults.factory "staged" (else zero)
        address vaultFactory; // vaults.factory "single" (else zero)
    }

    function _pid() internal view returns (bytes32) {
        return keccak256(bytes(vm.parseJsonString(cfg, ".fees.paymentsProductName")));
    }

    function _privacyPid() internal view returns (bytes32) {
        return keccak256(bytes(vm.parseJsonString(cfg, ".fees.privacyProductName")));
    }

    /// Chain label used in check lines and notes ("Base" on 8453 when the config has no chain.name).
    function _chainName() internal view returns (string memory) {
        if (vm.keyExistsJson(cfg, ".chain.name")) return vm.parseJsonString(cfg, ".chain.name");
        if (block.chainid == 8453) return "Base";
        revert Config("chain.name missing");
    }

    function _chainSlug() internal view returns (string memory) {
        if (vm.keyExistsJson(cfg, ".chain.slug")) return vm.parseJsonString(cfg, ".chain.slug");
        if (block.chainid == 8453) return "base";
        revert Config("chain.slug missing");
    }

    function _coreRecord() internal view returns (string memory) {
        if (vm.keyExistsJson(cfg, ".chain.coreRecord")) return vm.parseJsonString(cfg, ".chain.coreRecord");
        return string.concat("deployments/", vm.toString(block.chainid), "/omega.json");
    }

    function _txGasCap() internal view returns (uint256) {
        return vm.keyExistsJson(cfg, ".chain.txGasCap") ? _u(".chain.txGasCap") : EIP7825_TX_GAS_CAP;
    }

    /// true: OmegaVaultFactory (one transaction, as on Robinhood Chain); false: OmegaVaultFactoryStaged (two).
    function _singleTxVaults() internal view returns (bool) {
        if (!vm.keyExistsJson(cfg, ".vaults.factory")) return false;
        string memory k = vm.parseJsonString(cfg, ".vaults.factory");
        if (_streq(k, "staged")) return false;
        if (_streq(k, "single")) return true;
        revert Config("vaults.factory must be \"staged\" or \"single\"");
    }

    function _streq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(abi.encodePacked(a)) == keccak256(abi.encodePacked(b));
    }

    function _n(string memory a, string memory b) internal view returns (string memory) {
        return string.concat(a, _chainName(), b);
    }

    function _dexPid() internal view returns (bytes32) {
        return keccak256(bytes(vm.parseJsonString(cfg, ".dex.productName")));
    }

    /// OmegaFeeConfig products on the remote chain, all set in the constructor (a product added later waits the 48 h timelock):
    /// swaps (OmegaSwapRouter), privacy pools and shielded actions, vault fees (client-side, to the payments sink).
    function _remoteFeeProducts() internal pure returns (string[7] memory) {
        return ["SWAP_STANDARD", "SWAP_STABLE", "SWAP_SHIELDED", "POOL_DEPOSIT", "RELAY_MARGIN", "VAULT_CREATE", "VAULT_WITHDRAW"];
    }

    function _venues() internal view returns (address[] memory v, uint8[] memory k) {
        uint256 n;
        while (vm.keyExistsJson(cfg, string.concat(".swapRouter.venues[", vm.toString(n), "]"))) ++n;
        v = new address[](n);
        k = new uint8[](n);
        for (uint256 i = 0; i < n; ++i) {
            string memory key = string.concat(".swapRouter.venues[", vm.toString(i), "]");
            v[i] = vm.parseJsonAddress(cfg, string.concat(key, ".address"));
            k[i] = uint8(vm.parseJsonUint(cfg, string.concat(key, ".kind")));
        }
    }

    function _stables() internal view returns (address[] memory) {
        return vm.parseJsonAddressArray(cfg, ".swapRouter.stableAssets");
    }

    /// @notice Read-only probes of the remote-chain contracts Omega calls. Reverts before any transaction.
    ///         (_loadConfig already requires config.chainId == the connected chain.)
    function _validateRemoteExternals() internal view {
        if (block.chainid == 4663 || block.chainid == 46630) revert Config("remote phase: not for Robinhood Chain (home chain: DeployOmegaMainnet)");
        if (_u(".chainId") != block.chainid) revert Config("config chainId differs from the connected chain");
        if (_singleTxVaults() && _txGasCap() < SINGLE_TX_VAULT_MIN_CAP) {
            revert Config("vaults.factory \"single\" needs chain.txGasCap >= 24M (a one-transaction vault creation needs ~18.6M): use \"staged\"");
        }
        address weth = _a(".swapRouter.weth");
        _validateErc20(weth, "swapRouter.weth");
        address[] memory stables = _stables();
        if (stables.length == 0) revert Config("swapRouter.stableAssets is empty");
        for (uint256 i = 0; i < stables.length; ++i) _validateErc20(stables[i], "swapRouter.stableAssets");
        (address[] memory v,) = _venues();
        for (uint256 i = 0; i < v.length; ++i) {
            string memory key = string.concat(".swapRouter.venues[", vm.toString(i), "]");
            if (v[i].codehash != vm.parseJsonBytes32(cfg, string.concat(key, ".codehash"))) {
                revert ExternalCheckFailed(string.concat("venue code differs from its pinned codehash: ", vm.parseJsonString(cfg, string.concat(key, ".name"))));
            }
        }
        address sp = _a(".fees.acrossSpokePool");
        _requireCode(sp, "fees.acrossSpokePool");
        if (_word(sp, abi.encodeWithSignature("chainId()"), "SpokePool.chainId()") != block.chainid) revert ExternalCheckFailed("SpokePool.chainId() != this chain");
        (bool ok, bytes memory r) = sp.staticcall(abi.encodeWithSignature("wrappedNativeToken()"));
        if (!ok || abi.decode(r, (address)) != weth) revert ExternalCheckFailed("SpokePool.wrappedNativeToken() != swapRouter.weth");
        (ok, r) = sp.staticcall(abi.encodeWithSignature("pausedDeposits()"));
        if (!ok || abi.decode(r, (bool))) revert ExternalCheckFailed("SpokePool deposits paused");
        if (_u(".fees.destinationChainId") != 4663) revert Config("fees.destinationChainId must be 4663 (Robinhood Chain)");
        if (_a(".fees.destinationSink") == address(0)) revert Config("fees.destinationSink is zero");
        string[] memory ins = vm.parseJsonStringArray(cfg, ".fees.routes.inputs");
        if (ins.length == 0 || ins.length != vm.parseJsonAddressArray(cfg, ".fees.routes.outputs").length) revert Config("fees.routes inputs / outputs");
        string[7] memory names = _remoteFeeProducts();
        for (uint256 i = 0; i < 7; ++i) {
            if (_u(string.concat(".fees.starting.", names[i])) > 100) revert Config(string.concat("fees.starting.", names[i], " above the 1% ceiling"));
        }
        if (_u(".swapRouter.venueDelay") < 2 days) revert Config("swapRouter.venueDelay below 2 days");
        _role("admin");
        _role("feeGuardian");
        _validateRemoteDex();
        console2.log(_n("external ok: ", " WETH / stables / venue code / Across SpokePool / SwapRouter02"));
    }

    /// The OmegaSwapFeeAdapter of the shielded swaps: fee within SWAP_SHIELDED, 2-day router delay, SwapRouter02 has code.
    function _validateRemoteDex() internal view {
        if (_privacyPid() == _pid() || _dexPid() == _pid() || _dexPid() == _privacyPid()) revert Config("fees / dex product names must differ");
        if (_u(".dex.feeBps") > _u(".fees.starting.SWAP_SHIELDED")) revert Config("dex.feeBps above fees.starting.SWAP_SHIELDED");
        if (_u(".dex.routerDelay") < 2 days) revert Config("dex.routerDelay below 2 days");
        _requireCode(_a(".dex.swapRouter02"), "dex.swapRouter02");
    }

    /// Input assets of the fee forwarder: "native" or a token address string.
    function _routes() internal view returns (address[] memory ins, address[] memory outs) {
        string[] memory s = vm.parseJsonStringArray(cfg, ".fees.routes.inputs");
        outs = vm.parseJsonAddressArray(cfg, ".fees.routes.outputs");
        ins = new address[](s.length);
        for (uint256 i = 0; i < s.length; ++i) {
            ins[i] = keccak256(bytes(s[i])) == keccak256("native") ? Economics.NATIVE : vm.parseAddress(s[i]);
        }
    }

    function _deployRemote() internal returns (RemoteDeployment memory d) {
        d.assetRegistry = address(new AssetRegistry(deployer));
        d.feeCollector = address(new FeeCollector(deployer, AssetRegistry(d.assetRegistry)));
        d.paymentsFeeSink = address(new OmegaFeeSink(FeeCollector(payable(d.feeCollector)), _pid()));
        d.privacyFeeSink = address(new OmegaFeeSink(FeeCollector(payable(d.feeCollector)), _privacyPid()));
        d.feeConfig = _deployFeeConfig(d.paymentsFeeSink);
        d.feeForwarder = _deployForwarder(d.feeCollector);
        d.swapFeeAdapter = _deploySwapFeeAdapter(d.feeCollector);
        _wireCore(d);
        _wireSwapFeeAdapter(d.swapFeeAdapter);
        d.swapRouter = _deployRouter(d);
        _deployVaults(d);
        _handOver(d);
    }

    function _deployFeeConfig(address sink) internal returns (address) {
        string[7] memory names = _remoteFeeProducts();
        bytes32[] memory p = new bytes32[](7);
        uint16[] memory b = new uint16[](7);
        for (uint256 i = 0; i < 7; ++i) {
            p[i] = keccak256(bytes(names[i]));
            b[i] = uint16(_u(string.concat(".fees.starting.", names[i])));
        }
        return address(new OmegaFeeConfig(_role("admin"), _role("feeGuardian"), sink, p, b, _stables()));
    }

    /// Same contract and parameters as on Robinhood Chain (deploy/mainnet.config.json dex.*). The deployer is its admin
    /// only until _wireSwapFeeAdapter has proposed SwapRouter02 and handed every role to roles.admin.
    function _deploySwapFeeAdapter(address collector) internal returns (address) {
        return address(
            new OmegaSwapFeeAdapter(
                deployer, FeeCollector(payable(collector)), _dexPid(), uint16(_u(".dex.feeBps")), uint64(_u(".dex.routerDelay"))
            )
        );
    }

    /// Start the SwapRouter02 timelock now (anyone may call enableRouter after dex.routerDelay); every role to roles.admin.
    function _wireSwapFeeAdapter(address a) internal {
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(a);
        address admin = _role("admin");
        fa.grantRole(fa.ROUTER_MANAGER_ROLE(), deployer);
        fa.proposeRouter(_a(".dex.swapRouter02"));
        fa.renounceRole(fa.ROUTER_MANAGER_ROLE());
        fa.grantRole(fa.ROUTER_MANAGER_ROLE(), admin);
        fa.grantRole(fa.ROUTER_GUARDIAN_ROLE(), admin);
        fa.grantRole(ADMIN, admin);
        fa.renounceRole(ADMIN);
    }

    /// Quantum-resistant vaults: the Solidity ML-DSA-65 verifier and a factory of the same OmegaVault as Robinhood Chain.
    /// vaults.factory "staged" (default): OmegaVaultFactoryStaged checks the two possession proofs in two transactions (EIP-7825
    /// chains such as Base, OP Mainnet and Ethereum cap a transaction at 2^24 gas; a one-transaction creation needs ~18.6M);
    /// deployment key `vaultFactoryStaged` (its ABI differs: submitProof, not createVault). "single": OmegaVaultFactory, as on
    /// Robinhood Chain (chains whose cap is far above 18.6M, e.g. Arbitrum One's 32M); deployment key `vaultFactory`.
    /// Neither factory nor the verifier has an owner, a role or a fee (vault fees are client-side transfers to the payments
    /// OmegaFeeSink).
    function _deployVaults(RemoteDeployment memory d) internal {
        d.mldsaVerifier = address(new MLDSA65Verifier());
        if (_singleTxVaults()) d.vaultFactory = address(new OmegaVaultFactory(IPQVerifier(d.mldsaVerifier)));
        else d.vaultFactoryStaged = address(new OmegaVaultFactoryStaged(IPQVerifier(d.mldsaVerifier)));
    }

    function _deployForwarder(address collector) internal returns (address) {
        (address[] memory ins, address[] memory outs) = _routes();
        return address(
            new OmegaAcrossFeeForwarder(
                IFeeCollectorRelease(collector),
                IAcrossSpokePoolV3(_a(".fees.acrossSpokePool")),
                _u(".fees.destinationChainId"),
                _a(".fees.destinationSink"),
                _u(".fees.refundWindow"),
                ins,
                outs
            )
        );
    }

    function _wireCore(RemoteDeployment memory d) internal {
        AssetRegistry registry = AssetRegistry(d.assetRegistry);
        FeeCollector collector = FeeCollector(payable(d.feeCollector));
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), deployer);
        registry.listAsset(Economics.NATIVE, AssetRegistry.TokenClass.Native, 1);
        registry.listAsset(_a(".swapRouter.weth"), AssetRegistry.TokenClass.StandardERC20, 1);
        address[] memory stables = _stables();
        for (uint256 i = 0; i < stables.length; ++i) registry.listAsset(stables[i], AssetRegistry.TokenClass.StandardERC20, 1);
        registry.renounceRole(registry.ASSET_MANAGER_ROLE());
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), deployer);
        collector.registerProduct(_pid(), d.paymentsFeeSink, vm.parseJsonBytes32(cfg, ".fees.productMetadataHash"));
        collector.registerProduct(_privacyPid(), d.privacyFeeSink, vm.parseJsonBytes32(cfg, ".fees.productMetadataHash"));
        collector.registerProduct(_dexPid(), d.swapFeeAdapter, vm.parseJsonBytes32(cfg, ".dex.productMetadataHash"));
        collector.renounceRole(collector.PRODUCT_MANAGER_ROLE());
        collector.bindRouter(d.feeForwarder);
    }

    function _deployRouter(RemoteDeployment memory d) internal returns (address) {
        (address[] memory v, uint8[] memory k) = _venues();
        return address(
            new OmegaSwapRouter(
                _role("admin"),
                FeeCollector(payable(d.feeCollector)),
                IOmegaFeeConfig(d.feeConfig),
                bytes32(0),
                d.paymentsFeeSink,
                _a(".swapRouter.weth"),
                _stables(),
                uint64(_u(".swapRouter.venueDelay")),
                v,
                k,
                address(0)
            )
        );
    }

    /// Hand every role to roles.admin; the deployer keeps none.
    function _handOver(RemoteDeployment memory d) internal {
        address admin = _role("admin");
        AssetRegistry registry = AssetRegistry(d.assetRegistry);
        FeeCollector collector = FeeCollector(payable(d.feeCollector));
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), admin);
        registry.grantRole(ADMIN, admin);
        registry.renounceRole(ADMIN);
        collector.grantRole(collector.PAUSER_ROLE(), admin);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), admin);
        collector.grantRole(ADMIN, admin);
        collector.renounceRole(ADMIN);
    }

    function _checkRemote(RemoteDeployment memory d) internal {
        _checkCore(d);
        _checkFeeConfigAndForwarder(d);
        _checkRouter(d);
        _checkPrivacyCore(d);
        _checkSwapFeeAdapter(d);
        _checkVaults(d);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }

    function _checkCore(RemoteDeployment memory d) internal {
        address admin = _role("admin");
        _check(
            d.assetRegistry.code.length > 0 && d.feeCollector.code.length > 0 && d.paymentsFeeSink.code.length > 0
                && d.feeConfig.code.length > 0 && d.feeForwarder.code.length > 0 && d.swapRouter.code.length > 0
                && d.privacyFeeSink.code.length > 0 && d.swapFeeAdapter.code.length > 0 && d.mldsaVerifier.code.length > 0
                && _vaultFactory(d).code.length > 0,
            _n("code at every ", " contract")
        );
        AssetRegistry reg = AssetRegistry(d.assetRegistry);
        _check(reg.CHAIN_ID() == block.chainid, string.concat("AssetRegistry.CHAIN_ID == ", vm.toString(block.chainid)));
        _check(reg.isFeeAsset(Economics.NATIVE) && reg.isFeeAsset(_a(".swapRouter.weth")), "ETH and WETH are fee assets");
        address[] memory stables = _stables();
        for (uint256 i = 0; i < stables.length; ++i) _check(reg.isFeeAsset(stables[i]), "stable asset is a fee asset");
        _hasRole(d.assetRegistry, ADMIN, admin, "AssetRegistry: admin holds DEFAULT_ADMIN_ROLE");
        _hasRole(d.assetRegistry, reg.ASSET_MANAGER_ROLE(), admin, "AssetRegistry: admin holds ASSET_MANAGER_ROLE");
        _noRole(d.assetRegistry, ADMIN, deployer, "AssetRegistry: deployer has no DEFAULT_ADMIN_ROLE");
        _noRole(d.assetRegistry, reg.ASSET_MANAGER_ROLE(), deployer, "AssetRegistry: deployer has no ASSET_MANAGER_ROLE");

        FeeCollector c = FeeCollector(payable(d.feeCollector));
        _check(address(c.registry()) == d.assetRegistry, "FeeCollector.registry == AssetRegistry");
        _check(c.router() == d.feeForwarder, "FeeCollector.router == OmegaAcrossFeeForwarder (fees leave only to Robinhood Chain)");
        FeeCollector.Product memory p = c.getProduct(_pid());
        _check(p.active && p.adapter == d.paymentsFeeSink, "payments OmegaFeeSink is the active product adapter");
        _hasRole(d.feeCollector, ADMIN, admin, "FeeCollector: admin holds DEFAULT_ADMIN_ROLE");
        _hasRole(d.feeCollector, c.PAUSER_ROLE(), admin, "FeeCollector: admin holds PAUSER_ROLE");
        _hasRole(d.feeCollector, c.PRODUCT_MANAGER_ROLE(), admin, "FeeCollector: admin holds PRODUCT_MANAGER_ROLE");
        _noRole(d.feeCollector, ADMIN, deployer, "FeeCollector: deployer has no DEFAULT_ADMIN_ROLE");
        _noRole(d.feeCollector, c.PRODUCT_MANAGER_ROLE(), deployer, "FeeCollector: deployer has no PRODUCT_MANAGER_ROLE");

        OmegaFeeSink s = OmegaFeeSink(payable(d.paymentsFeeSink));
        _check(address(s.COLLECTOR()) == d.feeCollector && s.PRODUCT_ID() == _pid(), "OmegaFeeSink: COLLECTOR / PRODUCT_ID");
    }

    function _checkFeeConfigAndForwarder(RemoteDeployment memory d) internal {
        address admin = _role("admin");

        OmegaFeeConfig fc = OmegaFeeConfig(d.feeConfig);
        _check(fc.owner() == admin, _n("", " OmegaFeeConfig.owner == roles.admin"));
        _check(fc.guardian() == _role("feeGuardian"), _n("", " OmegaFeeConfig.guardian == roles.feeGuardian"));
        _check(fc.feeRecipient() == d.paymentsFeeSink, _n("", " OmegaFeeConfig.feeRecipient == payments OmegaFeeSink"));
        string[7] memory names = _remoteFeeProducts();
        for (uint256 i = 0; i < 7; ++i) {
            bytes32 pid = keccak256(bytes(names[i]));
            _check(
                fc.isProduct(pid) && fc.feeBps(pid) == _u(string.concat(".fees.starting.", names[i])),
                string.concat(_chainName(), " OmegaFeeConfig ", names[i], " == config")
            );
        }

        OmegaAcrossFeeForwarder f = OmegaAcrossFeeForwarder(payable(d.feeForwarder));
        _check(address(f.COLLECTOR()) == d.feeCollector, _n("OmegaAcrossFeeForwarder.COLLECTOR == ", " FeeCollector"));
        _check(address(f.SPOKE_POOL()) == _a(".fees.acrossSpokePool"), "OmegaAcrossFeeForwarder.SPOKE_POOL == fees.acrossSpokePool");
        _check(f.WRAPPED_NATIVE() == _a(".swapRouter.weth"), "OmegaAcrossFeeForwarder.WRAPPED_NATIVE == WETH");
        _check(f.DESTINATION_CHAIN_ID() == 4663, "OmegaAcrossFeeForwarder.DESTINATION_CHAIN_ID == 4663");
        _check(f.DESTINATION_SINK() == _a(".fees.destinationSink"), "OmegaAcrossFeeForwarder.DESTINATION_SINK == Robinhood Chain payments OmegaFeeSink");
        _check(f.REFUND_WINDOW() == _u(".fees.refundWindow"), "OmegaAcrossFeeForwarder.REFUND_WINDOW == config");
        (address[] memory ins, address[] memory outs) = _routes();
        for (uint256 i = 0; i < ins.length; ++i) _check(f.outputTokenFor(ins[i]) == outs[i], "fee route input -> Robinhood Chain output token");
        _check(!_hasAdminSurface(d.feeForwarder), "OmegaAcrossFeeForwarder: no owner / admin / role / pause function answers");
    }

    function _checkRouter(RemoteDeployment memory d) internal {
        address admin = _role("admin");
        address[] memory stables = _stables();

        OmegaSwapRouter r = OmegaSwapRouter(payable(d.swapRouter));
        _check(address(r.collector()) == d.feeCollector && address(r.feeConfig()) == d.feeConfig, "OmegaSwapRouter: collector / feeConfig");
        _check(r.FEE_SINK() == d.paymentsFeeSink && r.PRODUCT_ID() == bytes32(0), "OmegaSwapRouter in SINK mode, payments sink");
        _check(r.WETH() == _a(".swapRouter.weth"), "OmegaSwapRouter.WETH");
        _check(r.VENUE_DELAY() == _u(".swapRouter.venueDelay") && r.VENUE_DELAY() >= 2 days, "OmegaSwapRouter.VENUE_DELAY >= 2 days");
        _check(r.MAX_FEE_BPS_CEILING() == 100, "OmegaSwapRouter 1% ceiling");
        _check(r.PONS_V2_VENUE() == address(0), _n("no Pons on ", ": no OmegaPonsV2Venue"));
        (address[] memory v, uint8[] memory k) = _venues();
        for (uint256 i = 0; i < v.length; ++i) _check(r.isVenue(v[i], k[i]), string.concat("venue enabled at deployment: ", vm.toString(v[i])));
        for (uint256 i = 0; i < stables.length; ++i) _check(r.isStableAsset(stables[i]), "stable asset set on the router");
        _check(r.hasRole(ADMIN, admin), "OmegaSwapRouter: admin holds DEFAULT_ADMIN_ROLE");
        _check(!r.hasRole(ADMIN, deployer), "OmegaSwapRouter: deployer holds no role");
        _check(r.currentFeeBps(_a(".swapRouter.weth"), stables[0]) == OmegaFeeConfig(d.feeConfig).feeBps(STD), _n("router reads the live ", " SWAP_STANDARD rate"));
    }

    /// What the privacy add-on (OmegaPrivacyDeployBase._validatePrivacy) requires of the core.
    function _checkPrivacyCore(RemoteDeployment memory d) internal {
        OmegaFeeSink s = OmegaFeeSink(payable(d.privacyFeeSink));
        _check(address(s.COLLECTOR()) == d.feeCollector && s.PRODUCT_ID() == _privacyPid(), "privacy OmegaFeeSink: COLLECTOR / PRODUCT_ID");
        FeeCollector.Product memory p = FeeCollector(payable(d.feeCollector)).getProduct(_privacyPid());
        _check(p.active && p.adapter == d.privacyFeeSink, "privacy OmegaFeeSink is the active product adapter");
        _check(!_hasAdminSurface(d.privacyFeeSink), "privacy OmegaFeeSink: no owner / admin / role / pause function answers");
        _check(OmegaFeeConfig(d.feeConfig).MAX_FEE_BPS() == 100, _n("", " OmegaFeeConfig.MAX_FEE_BPS == 100"));
    }

    function _checkSwapFeeAdapter(RemoteDeployment memory d) internal {
        address admin = _role("admin");
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(d.swapFeeAdapter);
        _check(address(fa.collector()) == d.feeCollector && fa.PRODUCT_ID() == _dexPid(), "OmegaSwapFeeAdapter: collector / PRODUCT_ID");
        FeeCollector.Product memory p = FeeCollector(payable(d.feeCollector)).getProduct(_dexPid());
        _check(p.active && p.adapter == d.swapFeeAdapter, "OmegaSwapFeeAdapter is the active product adapter");
        _check(fa.FEE_BPS() == _u(".dex.feeBps"), "OmegaSwapFeeAdapter.FEE_BPS == dex.feeBps");
        _check(
            fa.FEE_BPS() <= OmegaFeeConfig(d.feeConfig).feeBps(keccak256("SWAP_SHIELDED")),
            "OmegaSwapFeeAdapter.FEE_BPS <= SWAP_SHIELDED (shielded surcharge is the difference)"
        );
        _check(fa.ROUTER_DELAY() == _u(".dex.routerDelay") && fa.ROUTER_DELAY() >= 2 days, "OmegaSwapFeeAdapter.ROUTER_DELAY >= 2 days");
        address r02 = _a(".dex.swapRouter02");
        _check(fa.routerEnabled(r02) || fa.routerEta(r02) != 0, "SwapRouter02 proposed (or already enabled) on the OmegaSwapFeeAdapter");
        _hasRole(d.swapFeeAdapter, ADMIN, admin, "OmegaSwapFeeAdapter: admin holds DEFAULT_ADMIN_ROLE");
        _hasRole(d.swapFeeAdapter, fa.ROUTER_MANAGER_ROLE(), admin, "OmegaSwapFeeAdapter: admin holds ROUTER_MANAGER_ROLE");
        _hasRole(d.swapFeeAdapter, fa.ROUTER_GUARDIAN_ROLE(), admin, "OmegaSwapFeeAdapter: admin holds ROUTER_GUARDIAN_ROLE");
        _noRole(d.swapFeeAdapter, ADMIN, deployer, "OmegaSwapFeeAdapter: deployer has no DEFAULT_ADMIN_ROLE");
        _noRole(d.swapFeeAdapter, fa.ROUTER_MANAGER_ROLE(), deployer, "OmegaSwapFeeAdapter: deployer has no ROUTER_MANAGER_ROLE");
    }

    function _vaultFactory(RemoteDeployment memory d) internal pure returns (address) {
        return d.vaultFactory != address(0) ? d.vaultFactory : d.vaultFactoryStaged;
    }

    function _checkVaults(RemoteDeployment memory d) internal {
        if (d.vaultFactory != address(0)) return _checkSingleTxVaults(d);
        OmegaVaultFactoryStaged f = OmegaVaultFactoryStaged(d.vaultFactoryStaged);
        _check(address(f.verifier()) == d.mldsaVerifier, "OmegaVaultFactoryStaged.verifier == MLDSA65Verifier");
        _check(d.mldsaVerifier.codehash == keccak256(type(MLDSA65Verifier).runtimeCode), "MLDSA65Verifier runtime == src/vault/MLDSA65Verifier.sol");
        _checkMldsaVector(d.mldsaVerifier);
        _check(
            f.STAGE_TTL() == 1 days
                && f.STAGED_CHALLENGE_TYPEHASH() == keccak256("OmegaStagedVaultCreation(address creator,bytes32 challenge)"),
            "OmegaVaultFactoryStaged: STAGE_TTL 1 day, creator-bound challenge type"
        );
        // The vault it deploys is src/vault/OmegaVault.sol: its CREATE2 address equals the one derived here from that init code.
        _check(
            _predictOk(d.vaultFactoryStaged, f.predictVault(_CHECK_DKH, _CHECK_RKH, 7 days, bytes32("check")), d.mldsaVerifier),
            "OmegaVaultFactoryStaged deploys src/vault/OmegaVault.sol (CREATE2 address from its init code)"
        );
        _check(!_hasAdminSurface(d.vaultFactoryStaged) && !_hasAdminSurface(d.mldsaVerifier), "OmegaVaultFactoryStaged / MLDSA65Verifier: no owner / admin / role / pause function answers");
    }

    /// vaults.factory "single": the Robinhood Chain OmegaVaultFactory (createVault checks both possession proofs at once).
    function _checkSingleTxVaults(RemoteDeployment memory d) internal {
        OmegaVaultFactory f = OmegaVaultFactory(d.vaultFactory);
        _check(d.vaultFactoryStaged == address(0), "one vault factory: OmegaVaultFactory (vaults.factory single), no staged factory");
        _check(address(f.verifier()) == d.mldsaVerifier, "OmegaVaultFactory.verifier == MLDSA65Verifier");
        _check(d.mldsaVerifier.codehash == keccak256(type(MLDSA65Verifier).runtimeCode), "MLDSA65Verifier runtime == src/vault/MLDSA65Verifier.sol");
        _checkMldsaVector(d.mldsaVerifier);
        _check(
            _predictOk(d.vaultFactory, f.predictVault(_CHECK_DKH, _CHECK_RKH, 7 days, bytes32("check")), d.mldsaVerifier),
            "OmegaVaultFactory deploys src/vault/OmegaVault.sol (CREATE2 address from its init code)"
        );
        _check(_txGasCap() >= SINGLE_TX_VAULT_MIN_CAP, "chain.txGasCap >= 24M: a one-transaction vault creation (~18.6M) fits");
        _check(!_hasAdminSurface(d.vaultFactory) && !_hasAdminSurface(d.mldsaVerifier), "OmegaVaultFactory / MLDSA65Verifier: no owner / admin / role / pause function answers");
    }

    bytes32 internal constant _CHECK_DKH = keccak256("omega.base.check.device");
    bytes32 internal constant _CHECK_RKH = keccak256("omega.base.check.recovery");

    function _predictOk(address factory, address predicted, address verifier) internal pure returns (bool) {
        bytes32 salt = keccak256(abi.encode(_CHECK_DKH, _CHECK_RKH, uint64(7 days), bytes32("check")));
        bytes32 ih = keccak256(abi.encodePacked(type(OmegaVault).creationCode, abi.encode(verifier, _CHECK_DKH, _CHECK_RKH, uint64(7 days))));
        return predicted == address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), factory, salt, ih)))));
    }

    function _writeRemote(RemoteDeployment memory d, string memory path) internal {
        string memory o = "omegaBase";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "assetRegistry", d.assetRegistry);
        vm.serializeAddress(o, "feeCollector", d.feeCollector);
        vm.serializeAddress(o, "paymentsFeeSink", d.paymentsFeeSink);
        vm.serializeAddress(o, "feeConfig", d.feeConfig);
        vm.serializeAddress(o, "feeForwarder", d.feeForwarder);
        vm.serializeAddress(o, "swapRouter", d.swapRouter);
        vm.serializeAddress(o, "privacyFeeSink", d.privacyFeeSink);
        vm.serializeAddress(o, "swapFeeAdapter", d.swapFeeAdapter);
        vm.serializeAddress(o, "mldsaVerifier", d.mldsaVerifier);
        string memory out = d.vaultFactory != address(0)
            ? vm.serializeAddress(o, "vaultFactory", d.vaultFactory)
            : vm.serializeAddress(o, "vaultFactoryStaged", d.vaultFactoryStaged);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readRemote(string memory path) internal view returns (RemoteDeployment memory d) {
        string memory j = vm.readFile(path);
        d.assetRegistry = vm.parseJsonAddress(j, ".assetRegistry");
        d.feeCollector = vm.parseJsonAddress(j, ".feeCollector");
        d.paymentsFeeSink = vm.parseJsonAddress(j, ".paymentsFeeSink");
        d.feeConfig = vm.parseJsonAddress(j, ".feeConfig");
        d.feeForwarder = vm.parseJsonAddress(j, ".feeForwarder");
        d.swapRouter = vm.parseJsonAddress(j, ".swapRouter");
        d.privacyFeeSink = vm.parseJsonAddress(j, ".privacyFeeSink");
        d.swapFeeAdapter = vm.parseJsonAddress(j, ".swapFeeAdapter");
        d.mldsaVerifier = vm.parseJsonAddress(j, ".mldsaVerifier");
        if (vm.keyExistsJson(j, ".vaultFactoryStaged")) d.vaultFactoryStaged = vm.parseJsonAddress(j, ".vaultFactoryStaged");
        if (vm.keyExistsJson(j, ".vaultFactory")) d.vaultFactory = vm.parseJsonAddress(j, ".vaultFactory");
    }

    /// The whole remote phase: probes, broadcast, checks, deployments file, follow-up notes (DeployOmegaRemote, DeployOmegaBase).
    function _runRemote() internal returns (RemoteDeployment memory d) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        _validateRemoteExternals();
        vm.startBroadcast(deployer);
        d = _deployRemote();
        vm.stopBroadcast();
        _checkRemote(d);
        _writeRemote(d, vm.parseJsonString(cfg, ".output"));
        string memory c = string.concat(" (", _chainName(), ")");
        console2.log(string.concat("AssetRegistry", c), d.assetRegistry);
        console2.log(string.concat("FeeCollector", c), d.feeCollector);
        console2.log(string.concat("OmegaFeeSink payments", c), d.paymentsFeeSink);
        console2.log(string.concat("OmegaFeeConfig", c), d.feeConfig);
        console2.log(string.concat("OmegaAcrossFeeForwarder", c), d.feeForwarder);
        console2.log(string.concat("OmegaSwapRouter", c), d.swapRouter);
        console2.log(string.concat("OmegaFeeSink privacy", c), d.privacyFeeSink);
        console2.log(string.concat("OmegaSwapFeeAdapter", c), d.swapFeeAdapter);
        console2.log(string.concat("MLDSA65Verifier", c), d.mldsaVerifier);
        if (d.vaultFactory != address(0)) console2.log(string.concat("OmegaVaultFactory", c), d.vaultFactory);
        else console2.log(string.concat("OmegaVaultFactoryStaged", c), d.vaultFactoryStaged);
        _logRemoteFollowUps(d);
    }

    function _logRemoteFollowUps(RemoteDeployment memory d) internal view {
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(d.swapFeeAdapter);
        address r02 = _a(".dex.swapRouter02");
        if (!fa.routerEnabled(r02)) {
            console2.log(_n("NOTE shielded swaps on ", " need SwapRouter02 enabled on the OmegaSwapFeeAdapter: anyone calls enableRouter(swapRouter02) once its 2-day timelock has passed (ETA"), uint256(fa.routerEta(r02)), ")");
        }
        console2.log(
            string.concat(
                "NOTE next on ", _chainName(), ": the privacy add-on (plan.mjs --privacy --config deploy/privacy.", _chainSlug(),
                ".config.json --core-deployment ", _coreRecord(), ")"
            )
        );
    }
}
