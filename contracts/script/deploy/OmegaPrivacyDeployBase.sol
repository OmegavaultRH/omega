// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../src/privacy/QuantumAuthPrivacyPool.sol";
import {PrivacyPoolFactory} from "../../src/privacy/PrivacyPoolFactory.sol";
import {QuantumPrivacyPoolFactory} from "../../src/privacy/QuantumPrivacyPoolFactory.sol";
import {PoseidonBytecode} from "../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {WithdrawPQVerifier} from "../../src/privacy/generated/WithdrawPQVerifier.sol";
import {RagequitVerifier} from "../../src/privacy/generated/RagequitVerifier.sol";
import {IPoolPQVerifier} from "../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IWithdrawPQVerifier, IRagequitVerifier
} from "../../src/privacy/interfaces/IPoseidon.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {ShieldedBatchSwap} from "../../src/privacy/actions/ShieldedBatchSwap.sol";
import {IShieldedPoolRegistry as IShieldedReg} from "../../src/privacy/interfaces/IShieldedAction.sol";
import {IERC5564Announcer as IAnnouncer} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {IL2GatewayRouterMinimal as IGatewayRouter} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";

/// @title OmegaPrivacyDeployBase — config, pre-deploy validation and post-deploy checks of the PRIVACY ADD-ON
///        (docs/privacy/deploy-addon.md). It deploys the privacy pools and shielded actions NEXT TO an EXISTING core
///        deployment and changes no core contract:
///          - the three PLONK verifiers in src/privacy/generated (universal setup: the public Hermez Powers of Tau;
///            `snarkjs plonk setup` is deterministic, so anyone rebuilds the same verifiers with
///            contracts/circuits/scripts/build.sh; there is no setup secret and no ceremony);
///          - Poseidon T2/T3/T4, PrivacyPoolRegistry (+ its PrivacyPoolFactory and QuantumPrivacyPoolFactory);
///          - the asset policies and the pools named in the config (classical and QuantumAuth), all governed pools:
///            deposit fee read live from the deployed OmegaFeeConfig (POOL_DEPOSIT), fees to the deployed privacy
///            OmegaFeeSink → FeeCollector → 40 / 50 / 10;
///          - ShieldedSwapAdapter (through the deployed OmegaSwapFeeAdapter), ShieldedSendAdapter, ShieldedBridgeAdapter,
///            ShieldedBatchSwap: no owner, no roles. ShieldedBridgeAdapter is Arbitrum-only: a config with
///            privacy.shieldedActions.bridgeAdapter=false (Base, deploy/privacy.base.config.json) skips it.
///        QuantumAuth pools verify ML-DSA-65 spend authorizations with the DEPLOYED core MLDSA65Verifier.
///        The deployer is the registry admin only while it sets the asset policies and creates the pools; it then
///        starts the admin transfer to roles.privacyAdmin (two-step). The founder's acceptAdmin() is printed as a
///        multisig action. Until then the deployer can only change policy for NEW pools: pools have no owner and never
///        read the registry, so no registry role can touch pool funds.
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/privacy.config.json). Core addresses: $OMEGA_CORE_DEPLOYMENT or
///         `.coreDeployment` (flat file of the core scripts, or the /admin/deploy deployments file `{contracts:{…}}`).
///         Verifier test vectors: $OMEGA_PRIVACY_VECTORS or circuits/fixtures/privacy_fixtures.json (real PLONK proofs).
abstract contract OmegaPrivacyDeployBase is OmegaDeployBase {
    bytes32 internal constant POOL_DEPOSIT = keccak256("POOL_DEPOSIT");
    bytes32 internal constant SWAP_SHIELDED = keccak256("SWAP_SHIELDED");
    bytes32 internal constant RELAY_MARGIN = keccak256("RELAY_MARGIN");

    struct PCore {
        address feeConfig;
        address feeCollector;
        address privacyFeeSink;
        address swapFeeAdapter;
        address assetRegistry;
        address mldsaVerifier;
    }

    struct PAddon {
        address withdrawVerifier;
        address withdrawPQVerifier;
        address ragequitVerifier;
        address poseidon1;
        address poseidon2;
        address poseidon3;
        address registry;
        address factory;
        address quantumFactory;
        address shieldedSwapAdapter;
        address shieldedSendAdapter;
        address shieldedBridgeAdapter;
        address shieldedBatchSwap;
        address[] pools;
    }

    string internal coreJson;
    string internal corePrefix;
    string internal vectorsJson;

    // =============================================================== inputs

    function _loadCore() internal returns (PCore memory c) {
        string memory p = vm.envOr("OMEGA_CORE_DEPLOYMENT", vm.parseJsonString(cfg, ".coreDeployment"));
        coreJson = vm.readFile(p);
        corePrefix = vm.keyExistsJson(coreJson, ".contracts") ? ".contracts." : ".";
        c.feeConfig = _core("feeConfig");
        c.feeCollector = _core("feeCollector");
        c.privacyFeeSink = _core("privacyFeeSink");
        c.swapFeeAdapter = _core("swapFeeAdapter");
        c.assetRegistry = _core("assetRegistry");
        c.mldsaVerifier = _core("mldsaVerifier");
        console2.log("core deployment", p);
    }

    function _core(string memory k) internal view returns (address) {
        string memory key = string.concat(corePrefix, k);
        if (!vm.keyExistsJson(coreJson, key)) revert Config(string.concat("core deployment has no ", k));
        return vm.parseJsonAddress(coreJson, key);
    }

    /// Real PLONK proofs (one per circuit) used to check the deployed verifiers: accept, and reject a changed signal.
    function _loadVerifiers() internal {
        string memory p = vm.envOr("OMEGA_PRIVACY_VECTORS", string("circuits/fixtures/privacy_fixtures.json"));
        vectorsJson = vm.readFile(p);
        console2.log("verifier test vectors", p);
    }

    /// Runtime code hash of each repo verifier (no immutables, so type(X).runtimeCode is exactly what CREATE stores).
    function _vruntime(uint256 i) internal pure returns (bytes32) {
        if (i == 0) return keccak256(type(WithdrawVerifier).runtimeCode);
        if (i == 1) return keccak256(type(WithdrawPQVerifier).runtimeCode);
        return keccak256(type(RagequitVerifier).runtimeCode);
    }

    // pools / asset policy (parallel arrays: forge decodes them without struct-order pitfalls)
    function _poolKeys() internal view returns (string[] memory) {
        return vm.parseJsonStringArray(cfg, ".privacy.pools.keys");
    }

    function _poolKinds() internal view returns (string[] memory) {
        return vm.parseJsonStringArray(cfg, ".privacy.pools.kinds");
    }

    function _poolAssets() internal view returns (address[] memory) {
        return vm.parseJsonAddressArray(cfg, ".privacy.pools.assets");
    }

    function _poolMins() internal view returns (uint256[] memory) {
        return vm.parseJsonUintArray(cfg, ".privacy.pools.minDeposits");
    }

    function _isQuantum(string memory kind) internal pure returns (bool) {
        bytes32 k = keccak256(bytes(kind));
        if (k == keccak256("quantum")) return true;
        if (k == keccak256("classical")) return false;
        revert Config("privacy.pools.kinds: each must be classical or quantum");
    }

    function _postman() internal view returns (address a) {
        a = _a(".privacy.aspPostman");
        if (a == address(0)) revert Config("privacy.aspPostman is zero: the founder's privacy operator account (ASP postman) must exist before the pools are created");
        if (a == deployer) revert Config("privacy.aspPostman equals the deployer");
    }

    // =============================================================== validation (read-only, before any transaction)

    function _validatePrivacy(PCore memory c) internal {
        // PLONK setup: committed verifiers record the published Hermez ptau hash and the pinned zkey hashes, and
        // bound every public signal below r (config .privacy.setup, when present, must match as well).
        _checkPlonkSetup(false);
        // PrivacyPoolRegistry needs a non-zero OmegaFeeConfig (governed pools only; red team RT5).
        if (c.feeConfig == address(0) || c.privacyFeeSink == address(0)) revert Config("core feeConfig / privacyFeeSink is zero");
        _requireCode(c.feeConfig, "core OmegaFeeConfig");
        _requireCode(c.feeCollector, "core FeeCollector");
        _requireCode(c.privacyFeeSink, "core privacy OmegaFeeSink");
        _requireCode(c.swapFeeAdapter, "core OmegaSwapFeeAdapter");
        _requireCode(c.assetRegistry, "core AssetRegistry");
        _requireCode(c.mldsaVerifier, "core MLDSA65Verifier");
        // The add-on must not overlap the core: a core file that already has a privacy registry is refused.
        if (vm.keyExistsJson(coreJson, string.concat(corePrefix, "privacyPoolRegistry"))) {
            if (_core("privacyPoolRegistry") != address(0)) revert Config("core deployment already has a PrivacyPoolRegistry");
        }
        OmegaFeeSink s = OmegaFeeSink(payable(c.privacyFeeSink));
        if (address(s.COLLECTOR()) != c.feeCollector) revert ExternalCheckFailed("privacy fee sink: COLLECTOR != core FeeCollector");
        if (s.PRODUCT_ID() != keccak256(bytes(vm.parseJsonString(cfg, ".privacy.feeProductName")))) {
            revert ExternalCheckFailed("privacy fee sink: PRODUCT_ID != privacy.feeProductName");
        }
        FeeCollector.Product memory p = FeeCollector(payable(c.feeCollector)).getProduct(s.PRODUCT_ID());
        if (p.adapter != c.privacyFeeSink || !p.active) revert ExternalCheckFailed("privacy fee sink: not the active FeeCollector product adapter");
        if (address(OmegaSwapFeeAdapter(c.swapFeeAdapter).collector()) != c.feeCollector) {
            revert ExternalCheckFailed("OmegaSwapFeeAdapter.COLLECTOR != core FeeCollector");
        }
        OmegaFeeConfig fc = OmegaFeeConfig(c.feeConfig);
        if (fc.MAX_FEE_BPS() != 100) revert ExternalCheckFailed("core fee table: MAX_FEE_BPS != 100");
        bytes32[3] memory prods = [POOL_DEPOSIT, SWAP_SHIELDED, RELAY_MARGIN];
        for (uint256 i = 0; i < 3; ++i) {
            if (!fc.isProduct(prods[i])) revert ExternalCheckFailed("core fee table lacks POOL_DEPOSIT / SWAP_SHIELDED / RELAY_MARGIN");
        }
        if (OmegaSwapFeeAdapter(c.swapFeeAdapter).FEE_BPS() > fc.feeBps(SWAP_SHIELDED)) {
            revert ExternalCheckFailed("OmegaSwapFeeAdapter.FEE_BPS > SWAP_SHIELDED");
        }
        // Asset policies and pools.
        address[] memory pa = vm.parseJsonAddressArray(cfg, ".privacy.assetPolicy.assets");
        uint256[] memory pf = vm.parseJsonUintArray(cfg, ".privacy.assetPolicy.floors");
        uint256[] memory pc = vm.parseJsonUintArray(cfg, ".privacy.assetPolicy.ceilings");
        if (pa.length == 0 || pa.length != pf.length || pa.length != pc.length) revert Config("privacy.assetPolicy arrays");
        for (uint256 i = 0; i < pa.length; ++i) {
            if (pf[i] == 0 || pf[i] > pc[i] || pc[i] > type(uint128).max) revert Config("privacy.assetPolicy: floor / ceiling");
            if (pa[i] != address(0)) _validateErc20(pa[i], "privacy.assetPolicy asset");
            AssetRegistry.AssetConfig memory ac =
                AssetRegistry(c.assetRegistry).getAsset(pa[i] == address(0) ? 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE : pa[i]);
            if (!ac.listed) revert ExternalCheckFailed("privacy.assetPolicy asset is not listed in the core AssetRegistry");
        }
        string[] memory keys = _poolKeys();
        string[] memory kinds = _poolKinds();
        address[] memory assets = _poolAssets();
        uint256[] memory mins = _poolMins();
        if (keys.length == 0 || keys.length != kinds.length || keys.length != assets.length || keys.length != mins.length) {
            revert Config("privacy.pools arrays");
        }
        for (uint256 i = 0; i < keys.length; ++i) {
            _isQuantum(kinds[i]);
            bool covered;
            for (uint256 k = 0; k < pa.length; ++k) {
                if (pa[k] == assets[i] && mins[i] >= pf[k] && mins[i] <= pc[k]) covered = true;
            }
            if (!covered) revert Config(string.concat("privacy.pools: no asset policy covers ", keys[i]));
        }
        _postman();
        _role("privacyAdmin");
        _role("privacyGuardian");
        _validateShieldedExternals();
        console2.log("external ok: core fee table / privacy fee sink / swap fee adapter / ML-DSA verifier");
    }

    // =============================================================== deploy (inside the broadcast)

    function _deployPrivacyAddon(PCore memory c) internal returns (PAddon memory a) {
        a.withdrawVerifier = address(new WithdrawVerifier());
        a.withdrawPQVerifier = address(new WithdrawPQVerifier());
        a.ragequitVerifier = address(new RagequitVerifier());
        a.poseidon1 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1);
        a.poseidon2 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2);
        a.poseidon3 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3);
        PrivacyPoolRegistry r = _deployRegistry(c, a);
        a.registry = address(r);
        a.factory = address(r.FACTORY());
        a.quantumFactory = address(r.QUANTUM_FACTORY());
        _setPolicies(r);
        a.pools = _createPools(r, c.privacyFeeSink);
        _deployShielded(c, a);
        // Two-step: the founder's privacyAdmin wallet calls acceptAdmin() (printed below as a multisig action).
        r.transferAdmin(_role("privacyAdmin"));
    }

    function _deployRegistry(PCore memory c, PAddon memory a) internal returns (PrivacyPoolRegistry) {
        return new PrivacyPoolRegistry(
            deployer, // temporary admin: asset policies + pools, then transferAdmin(roles.privacyAdmin)
            _role("privacyGuardian"),
            AssetRegistry(c.assetRegistry),
            IWithdrawVerifier(a.withdrawVerifier),
            IRagequitVerifier(a.ragequitVerifier),
            IPoseidon1(a.poseidon1),
            IPoseidon2(a.poseidon2),
            IPoseidon3(a.poseidon3),
            IWithdrawPQVerifier(a.withdrawPQVerifier),
            IPoolPQVerifier(c.mldsaVerifier),
            c.feeConfig,
            c.privacyFeeSink
        );
    }

    function _setPolicies(PrivacyPoolRegistry r) internal {
        address[] memory pa = vm.parseJsonAddressArray(cfg, ".privacy.assetPolicy.assets");
        uint256[] memory pf = vm.parseJsonUintArray(cfg, ".privacy.assetPolicy.floors");
        uint256[] memory pc = vm.parseJsonUintArray(cfg, ".privacy.assetPolicy.ceilings");
        for (uint256 i = 0; i < pa.length; ++i) r.setAssetPolicy(pa[i], true, 0, uint128(pf[i]), uint128(pc[i]));
    }

    function _createPools(PrivacyPoolRegistry r, address sink) internal returns (address[] memory pools) {
        string[] memory kinds = _poolKinds();
        address[] memory assets = _poolAssets();
        uint256[] memory mins = _poolMins();
        address postman = _postman();
        pools = new address[](kinds.length);
        for (uint256 i = 0; i < kinds.length; ++i) {
            PrivacyPoolRegistry.PoolConfig memory pcfg = PrivacyPoolRegistry.PoolConfig({
                asset: assets[i],
                vettingFeeBps: 0,
                feeSink: sink,
                aspPostman: postman,
                minDeposit: uint128(mins[i])
            });
            pools[i] = _isQuantum(kinds[i]) ? r.createQuantumAuthPool(pcfg) : r.createPool(pcfg);
        }
    }

    function _deployShielded(PCore memory c, PAddon memory a) internal {
        IShieldedReg reg = IShieldedReg(a.registry);
        IOmegaFeeConfig fc = IOmegaFeeConfig(c.feeConfig);
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(c.swapFeeAdapter);
        address sink = c.privacyFeeSink;
        a.shieldedSwapAdapter = address(new ShieldedSwapAdapter(reg, fa, _a(".external.weth"), fc, sink));
        a.shieldedSendAdapter = address(new ShieldedSendAdapter(reg, IAnnouncer(_a(_sa("erc5564Announcer"))), fc, sink));
        if (_bridgeAdapterWanted()) {
            a.shieldedBridgeAdapter = address(new ShieldedBridgeAdapter(reg, IGatewayRouter(_a(_sa("l2GatewayRouter"))), fc, sink));
        }
        if (_flag(_sa("batchSwap"))) {
            a.shieldedBatchSwap = address(
                new ShieldedBatchSwap(reg, fa, uint64(_u(_sa("batchEpochLength"))), uint64(_u(_sa("batchRefundDelay"))))
            );
        }
    }

    /// @notice Founder follow-ups the deployer cannot do, printed as multisig actions (plan.mjs lists them).
    function _logFollowUps(PCore memory c, PAddon memory a) internal view {
        PrivacyPoolRegistry r = PrivacyPoolRegistry(a.registry);
        if (r.admin() != _role("privacyAdmin")) {
            console2.log("PRIVACY ADMIN MULTISIG ACTION (accept the registry admin role; until then the deployer is admin of the registry's policy for NEW pools only): to", a.registry);
            console2.log(vm.toString(abi.encodeCall(PrivacyPoolRegistry.acceptAdmin, ())));
        }
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(c.swapFeeAdapter);
        address router = _a(".external.swapRouter02");
        if (!fa.routerEnabled(router)) {
            console2.log("NOTE shielded swaps need SwapRouter02 enabled on the core OmegaSwapFeeAdapter: anyone calls enableRouter(swapRouter02) once its 2-day timelock has passed (ETA", uint256(fa.routerEta(router)), ")");
        }
        console2.log("NOTE the ASP postman (privacy.aspPostman) must publish an ASP root (relayer service, RELAYER_ASP=true) before private withdrawals work; ragequit works without it");
    }

    // =============================================================== checks (deploy script and VerifyOmegaPrivacy)

    function _checkPrivacyAddon(PCore memory c, PAddon memory a) internal {
        if (a.registry == address(0) || a.registry.code.length == 0) {
            _check(false, "PrivacyPoolRegistry deployed");
            return;
        }
        PrivacyPoolRegistry r = PrivacyPoolRegistry(a.registry);
        // verifiers: exact repo code (PLONK, public Hermez ptau), and each accepts a real proof and rejects a changed signal
        _check(a.withdrawVerifier.codehash == _vruntime(0), "WithdrawVerifier runtime == src/privacy/generated/WithdrawVerifier.sol (PLONK)");
        _check(a.withdrawPQVerifier.codehash == _vruntime(1), "WithdrawPQVerifier runtime == src/privacy/generated/WithdrawPQVerifier.sol (PLONK)");
        _check(a.ragequitVerifier.codehash == _vruntime(2), "RagequitVerifier runtime == src/privacy/generated/RagequitVerifier.sol (PLONK)");
        _checkVectors(a);
        _check(IPoseidon2(a.poseidon2).poseidon([uint256(1), uint256(2)]) == POSEIDON2_1_2, "Poseidon T3 matches circomlib Poseidon([1,2])");
        _check(IPoseidon1(a.poseidon1).poseidon([uint256(0)]) != 0 && IPoseidon3(a.poseidon3).poseidon([uint256(0), 0, 0]) != 0, "Poseidon T2 / T4 answer");
        // registry wiring
        _check(address(r.VERIFIER()) == a.withdrawVerifier, "PrivacyPoolRegistry.VERIFIER == WithdrawVerifier");
        _check(address(r.RAGEQUIT_VERIFIER()) == a.ragequitVerifier, "PrivacyPoolRegistry.RAGEQUIT_VERIFIER == RagequitVerifier");
        _check(address(r.PQ_WITHDRAW_VERIFIER()) == a.withdrawPQVerifier, "PrivacyPoolRegistry.PQ_WITHDRAW_VERIFIER == WithdrawPQVerifier");
        _check(address(r.PQ_AUTH_VERIFIER()) == c.mldsaVerifier, "PrivacyPoolRegistry.PQ_AUTH_VERIFIER == core MLDSA65Verifier");
        _check(
            address(r.H1()) == a.poseidon1 && address(r.H2()) == a.poseidon2 && address(r.H3()) == a.poseidon3,
            "PrivacyPoolRegistry Poseidon contracts"
        );
        _check(address(r.FACTORY()) == a.factory && PrivacyPoolFactory(a.factory).REGISTRY() == a.registry, "PrivacyPoolFactory <-> registry");
        _check(
            address(r.QUANTUM_FACTORY()) == a.quantumFactory && QuantumPrivacyPoolFactory(a.quantumFactory).REGISTRY() == a.registry,
            "QuantumPrivacyPoolFactory <-> registry"
        );
        _check(address(r.ASSET_REGISTRY()) == c.assetRegistry, "PrivacyPoolRegistry.ASSET_REGISTRY == core AssetRegistry");
        _check(r.FEE_CONFIG() == c.feeConfig, "PrivacyPoolRegistry.FEE_CONFIG == core OmegaFeeConfig (governed pools)");
        _check(r.GOVERNED_FEE_SINK() == c.privacyFeeSink, "PrivacyPoolRegistry.GOVERNED_FEE_SINK == core privacy OmegaFeeSink");
        address admin = _role("privacyAdmin");
        _check(r.guardian() == _role("privacyGuardian") && r.guardian() != deployer, "PrivacyPoolRegistry.guardian == roles.privacyGuardian");
        _check(
            (r.admin() == admin && r.pendingAdmin() == address(0)) || (r.admin() == deployer && r.pendingAdmin() == admin),
            "PrivacyPoolRegistry admin == roles.privacyAdmin, or transfer to it pending (founder calls acceptAdmin)"
        );
        // asset policies
        address[] memory pa = vm.parseJsonAddressArray(cfg, ".privacy.assetPolicy.assets");
        uint256[] memory pf = vm.parseJsonUintArray(cfg, ".privacy.assetPolicy.floors");
        uint256[] memory pc = vm.parseJsonUintArray(cfg, ".privacy.assetPolicy.ceilings");
        for (uint256 i = 0; i < pa.length; ++i) {
            PrivacyPoolRegistry.AssetPolicy memory p = r.assetPolicy(pa[i]);
            _check(
                p.enabled && p.maxVettingFeeBps == 0 && p.minDepositFloor == pf[i] && p.minDepositCeiling == pc[i] && r.isAssetAllowed(pa[i]),
                string.concat("asset policy == config: ", vm.toString(pa[i]))
            );
        }
        // pools
        string[] memory keys = _poolKeys();
        string[] memory kinds = _poolKinds();
        address[] memory assets = _poolAssets();
        uint256[] memory mins = _poolMins();
        _check(a.pools.length == keys.length && r.allPools().length == keys.length, "every configured pool exists and no other");
        uint256 depositBps = OmegaFeeConfig(c.feeConfig).feeBps(POOL_DEPOSIT);
        for (uint256 i = 0; i < a.pools.length && i < keys.length; ++i) _checkPool(c, a, keys[i], kinds[i], assets[i], mins[i], depositBps);
        _checkShieldedAddon(c, a);
    }

    function _checkPool(
        PCore memory c,
        PAddon memory a,
        string memory key,
        string memory kind,
        address asset,
        uint256 minDeposit,
        uint256 depositBps
    ) internal {
        address pool = _poolOf(a, key);
        PrivacyPoolRegistry.PoolRecord memory rec = PrivacyPoolRegistry(a.registry).getPool(pool);
        bool q = _isQuantum(kind);
        PrivacyPoolBase b = PrivacyPoolBase(payable(pool));
        _check(
            rec.status == PrivacyPoolRegistry.Status.Active && rec.kind == (q ? PrivacyPoolRegistry.PoolKind.QuantumAuth : PrivacyPoolRegistry.PoolKind.Classical)
                && rec.asset == asset && rec.minDeposit == minDeposit && rec.aspPostman == _postman() && rec.feeSink == c.privacyFeeSink
                && rec.vettingFeeBps == 0,
            string.concat(key, ": registry record == config (kind, asset, minimum, postman, fee sink)")
        );
        _check(
            b.ASSET() == asset && b.MIN_DEPOSIT() == minDeposit && b.ASP_POSTMAN() == _postman() && address(b.FEE_SINK()) == c.privacyFeeSink
                && address(b.FEE_CONFIG()) == c.feeConfig && b.VETTING_FEE_BPS() == 0,
            string.concat(key, ": pool immutables (asset, minimum, postman, privacy fee sink, governed fee table)")
        );
        _check(b.depositFeeBps() == depositBps && depositBps <= 100, string.concat(key, ": deposit fee == OmegaFeeConfig POOL_DEPOSIT (<= 1%)"));
        _check(b.depositsOpen() && b.aspRoot() == 0 && b.accruedFees() == 0, string.concat(key, ": fresh (deposits open, no ASP root yet, no fees)"));
        if (q) {
            QuantumAuthPrivacyPool qp = QuantumAuthPrivacyPool(payable(pool));
            _check(
                address(qp.VERIFIER()) == a.withdrawPQVerifier && address(qp.PQ_VERIFIER()) == c.mldsaVerifier,
                string.concat(key, ": QuantumAuth verifiers (WithdrawPQVerifier, core MLDSA65Verifier)")
            );
        } else {
            OmegaPrivacyPool op = OmegaPrivacyPool(payable(pool));
            _check(
                address(op.VERIFIER()) == a.withdrawVerifier && address(op.RAGEQUIT_VERIFIER()) == a.ragequitVerifier,
                string.concat(key, ": classical verifiers (WithdrawVerifier, RagequitVerifier)")
            );
        }
        _check(!_hasAdminSurface(pool), string.concat(key, ": no owner / admin / role / pause function answers"));
        _checkEmpty(pool, key);
    }

    function _poolOf(PAddon memory a, string memory key) internal view returns (address) {
        string[] memory keys = _poolKeys();
        for (uint256 i = 0; i < keys.length && i < a.pools.length; ++i) {
            if (keccak256(bytes(keys[i])) == keccak256(bytes(key))) return a.pools[i];
        }
        return address(0);
    }

    function _checkVectors(PAddon memory a) internal {
        uint256[24] memory pr = _proof(".native.withdrawals.full");
        uint256[] memory p = vm.parseJsonUintArray(vectorsJson, ".native.withdrawals.full.pub");
        uint256[6] memory w;
        for (uint256 i = 0; i < 6; ++i) w[i] = p[i];
        bool good = IWithdrawVerifier(a.withdrawVerifier).verifyProof(pr, w);
        w[0] = w[0] + 1;
        bool bad = IWithdrawVerifier(a.withdrawVerifier).verifyProof(pr, w);
        _check(good && !bad, "WithdrawVerifier accepts a real PLONK proof and rejects a changed public signal");

        pr = _proof(".pq.withdrawals.partial");
        p = vm.parseJsonUintArray(vectorsJson, ".pq.withdrawals.partial.pub");
        uint256[7] memory q;
        for (uint256 i = 0; i < 7; ++i) q[i] = p[i];
        good = IWithdrawPQVerifier(a.withdrawPQVerifier).verifyProof(pr, q);
        q[0] = q[0] + 1;
        bad = IWithdrawPQVerifier(a.withdrawPQVerifier).verifyProof(pr, q);
        _check(good && !bad, "WithdrawPQVerifier accepts a real PLONK proof and rejects a changed public signal");

        pr = _proof(".native.ragequits.alice");
        p = vm.parseJsonUintArray(vectorsJson, ".native.ragequits.alice.pub");
        uint256[5] memory rq;
        for (uint256 i = 0; i < 5; ++i) rq[i] = p[i];
        good = IRagequitVerifier(a.ragequitVerifier).verifyProof(pr, rq);
        rq[0] = rq[0] + 1;
        bad = IRagequitVerifier(a.ragequitVerifier).verifyProof(pr, rq);
        _check(good && !bad, "RagequitVerifier accepts a real PLONK proof and rejects a changed public signal");
    }

    function _proof(string memory key) internal view returns (uint256[24] memory pr) {
        uint256[] memory x = vm.parseJsonUintArray(vectorsJson, string.concat(key, ".proof"));
        if (x.length != 24) revert Config("verifier test vector: proof is not 24 words");
        for (uint256 i = 0; i < 24; ++i) pr[i] = x[i];
    }

    function _checkShieldedAddon(PCore memory c, PAddon memory a) internal {
        ShieldedSwapAdapter sw = ShieldedSwapAdapter(payable(a.shieldedSwapAdapter));
        _checkShieldedCommon(address(sw), "ShieldedSwapAdapter", a.registry);
        _check(address(sw.FEE_ADAPTER()) == c.swapFeeAdapter, "ShieldedSwapAdapter.FEE_ADAPTER == core OmegaSwapFeeAdapter");
        _check(sw.WETH() == _a(".external.weth"), "ShieldedSwapAdapter.WETH == config weth");
        ShieldedSendAdapter se = ShieldedSendAdapter(payable(a.shieldedSendAdapter));
        _checkShieldedCommon(address(se), "ShieldedSendAdapter", a.registry);
        address ann = _a(_sa("erc5564Announcer"));
        _check(address(se.ANNOUNCER()) == ann && se.STEALTH_SCHEME_ID() == 1, "ShieldedSendAdapter.ANNOUNCER == config erc5564Announcer, scheme 1");
        if (ann != address(0)) {
            (bool ok, string memory why) = _probeAnnouncer(ann);
            _check(ok, string.concat("ERC-5564 announcer answers announce() with the standard event (simulated)", _why(why)));
        }
        if (_bridgeAdapterWanted()) _checkBridgeAdapter(a);
        else _check(a.shieldedBridgeAdapter == address(0), "no ShieldedBridgeAdapter (privacy.shieldedActions.bridgeAdapter=false: no ArbSys / L2GatewayRouter on this chain)");
        address[3] memory sa = [a.shieldedSwapAdapter, a.shieldedSendAdapter, a.shieldedBridgeAdapter];
        string[3] memory sn = ["ShieldedSwapAdapter", "ShieldedSendAdapter", "ShieldedBridgeAdapter"];
        for (uint256 i = 0; i < 3; ++i) {
            if (sa[i] == address(0)) continue; // bridge adapter not deployed (checked above)
            ShieldedSendAdapter s = ShieldedSendAdapter(payable(sa[i]));
            _check(
                address(s.FEE_CONFIG()) == c.feeConfig && s.FEE_SINK() == c.privacyFeeSink,
                string.concat(sn[i], ".FEE_CONFIG / FEE_SINK == core OmegaFeeConfig / privacy OmegaFeeSink")
            );
        }
        if (a.shieldedBatchSwap != address(0)) {
            ShieldedBatchSwap x = ShieldedBatchSwap(a.shieldedBatchSwap);
            _check(address(x.POOL_REGISTRY()) == a.registry && address(x.FEE_ADAPTER()) == c.swapFeeAdapter, "ShieldedBatchSwap wiring (registry, core OmegaSwapFeeAdapter)");
            _check(
                x.EPOCH_LENGTH() == _u(_sa("batchEpochLength")) && x.REFUND_DELAY() == _u(_sa("batchRefundDelay")),
                "ShieldedBatchSwap.EPOCH_LENGTH / REFUND_DELAY == config"
            );
            _check(!_hasAdminSurface(address(x)), "ShieldedBatchSwap: no owner / admin / role / pause function answers");
            _checkEmpty(address(x), "ShieldedBatchSwap");
        } else {
            _check(!_flag(_sa("batchSwap")), "ShieldedBatchSwap present when privacy.shieldedActions.batchSwap is true");
        }
        OmegaFeeConfig fc = OmegaFeeConfig(c.feeConfig);
        _check(
            fc.feeBps(POOL_DEPOSIT) <= 100 && fc.feeBps(SWAP_SHIELDED) <= 100 && fc.feeBps(RELAY_MARGIN) <= 100,
            "core fee table: POOL_DEPOSIT / SWAP_SHIELDED / RELAY_MARGIN <= 1%"
        );
        _check(OmegaSwapFeeAdapter(c.swapFeeAdapter).FEE_BPS() <= fc.feeBps(SWAP_SHIELDED), "core OmegaSwapFeeAdapter.FEE_BPS <= SWAP_SHIELDED (shielded surcharge is the difference)");
        _checkMldsaVector(c.mldsaVerifier);
    }

    function _checkBridgeAdapter(PAddon memory a) internal {
        ShieldedBridgeAdapter br = ShieldedBridgeAdapter(payable(a.shieldedBridgeAdapter));
        _checkShieldedCommon(address(br), "ShieldedBridgeAdapter", a.registry);
        address gw = _a(_sa("l2GatewayRouter"));
        _check(address(br.GATEWAY_ROUTER()) == gw && br.ARBSYS() == ARBSYS, "ShieldedBridgeAdapter.GATEWAY_ROUTER == config, ARBSYS == 0x64");
        if (gw != address(0)) {
            (bool ok, string memory why) = _probeGateway(gw, _a(_sa("l1GatewayRouter")), _a(_sa("l1Weth")), _a(".external.weth"));
            _check(ok, string.concat("L2GatewayRouter routes L1 WETH to config weth, counterpart == l1GatewayRouter", _why(why)));
        }
        if (_flag(_sa("requireArbSys"))) _check(_probeArbSys(), "ArbSys(0x64).arbChainID() == chain id");
        else console2.log("SKIP ArbSys(0x64) probe: privacy.shieldedActions.requireArbSys=false (local fork only)");
    }

    // =============================================================== deployments file

    function _writePrivacy(PAddon memory a, string memory path) internal {
        string memory o = "privacy";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "withdrawVerifier", a.withdrawVerifier);
        vm.serializeAddress(o, "withdrawPQVerifier", a.withdrawPQVerifier);
        vm.serializeAddress(o, "ragequitVerifier", a.ragequitVerifier);
        vm.serializeAddress(o, "poseidon1", a.poseidon1);
        vm.serializeAddress(o, "poseidon2", a.poseidon2);
        vm.serializeAddress(o, "poseidon3", a.poseidon3);
        vm.serializeAddress(o, "privacyPoolRegistry", a.registry);
        vm.serializeAddress(o, "privacyPoolFactory", a.factory);
        vm.serializeAddress(o, "quantumPoolFactory", a.quantumFactory);
        vm.serializeAddress(o, "shieldedSwapAdapter", a.shieldedSwapAdapter);
        vm.serializeAddress(o, "shieldedSendAdapter", a.shieldedSendAdapter);
        vm.serializeAddress(o, "shieldedBridgeAdapter", a.shieldedBridgeAdapter);
        vm.serializeAddress(o, "shieldedBatchSwap", a.shieldedBatchSwap);
        string[] memory keys = _poolKeys();
        string memory out;
        for (uint256 i = 0; i < keys.length; ++i) out = vm.serializeAddress(o, keys[i], a.pools[i]);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    /// @dev Reads the add-on addresses from the flat file DeployOmegaPrivacy writes, or from the deployments file the
    ///      founder saves from /admin/deploy (`{format, contracts: {...}, transactions}`, contracts/deployments/4663/privacy.json).
    function _readPrivacy(string memory path) internal view returns (PAddon memory a) {
        string memory j = vm.readFile(path);
        string memory p = vm.keyExistsJson(j, ".contracts") ? ".contracts." : ".";
        a.withdrawVerifier = vm.parseJsonAddress(j, string.concat(p, "withdrawVerifier"));
        a.withdrawPQVerifier = vm.parseJsonAddress(j, string.concat(p, "withdrawPQVerifier"));
        a.ragequitVerifier = vm.parseJsonAddress(j, string.concat(p, "ragequitVerifier"));
        a.poseidon1 = vm.parseJsonAddress(j, string.concat(p, "poseidon1"));
        a.poseidon2 = vm.parseJsonAddress(j, string.concat(p, "poseidon2"));
        a.poseidon3 = vm.parseJsonAddress(j, string.concat(p, "poseidon3"));
        a.registry = vm.parseJsonAddress(j, string.concat(p, "privacyPoolRegistry"));
        a.factory = vm.parseJsonAddress(j, string.concat(p, "privacyPoolFactory"));
        a.quantumFactory = vm.parseJsonAddress(j, string.concat(p, "quantumPoolFactory"));
        a.shieldedSwapAdapter = vm.parseJsonAddress(j, string.concat(p, "shieldedSwapAdapter"));
        a.shieldedSendAdapter = vm.parseJsonAddress(j, string.concat(p, "shieldedSendAdapter"));
        a.shieldedBridgeAdapter = vm.parseJsonAddress(j, string.concat(p, "shieldedBridgeAdapter"));
        a.shieldedBatchSwap = vm.parseJsonAddress(j, string.concat(p, "shieldedBatchSwap"));
        string[] memory keys = _poolKeys();
        a.pools = new address[](keys.length);
        for (uint256 i = 0; i < keys.length; ++i) a.pools[i] = vm.parseJsonAddress(j, string.concat(p, keys[i]));
    }
}
