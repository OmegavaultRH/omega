// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {Script, console2} from "forge-std/Script.sol";
import {Vm} from "forge-std/Vm.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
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
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {OmegaUniversalSwapAdapter} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaPonsV2Venue} from "../../src/dex/venues/OmegaPonsV2Venue.sol";
import {PoolRegistry} from "../../src/dex/PoolRegistry.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {MLDSA65Verifier} from "../../src/vault/MLDSA65Verifier.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolFactory} from "../../src/privacy/PrivacyPoolFactory.sol";
import {QuantumPrivacyPoolFactory} from "../../src/privacy/QuantumPrivacyPoolFactory.sol";
import {IPoseidon2} from "../../src/privacy/interfaces/IPoseidon.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {ShieldedBatchSwap} from "../../src/privacy/actions/ShieldedBatchSwap.sol";
import {IShieldedPoolRegistry as IShieldedReg} from "../../src/privacy/interfaces/IShieldedAction.sol";
import {IERC5564Announcer as IAnnouncer} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {IL2GatewayRouterMinimal as IGatewayRouter} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";
import {OmegaFeeWrapperBase} from "../../src/fees/OmegaFeeWrapperBase.sol";
import {
    IAcrossSpokePoolV3, IL2GatewayRouterOut, IERC5564AnnouncerMin
} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";

/// @title OmegaDeployBase — shared config loading, external-contract validation and role/wiring checks
///        for the production deploy scripts (script/deploy/*.s.sol).
/// @notice Every address and parameter comes from the JSON file named by $OMEGA_DEPLOY_CONFIG
///         (template: deploy/mainnet.config.template.json). Nothing chain-specific is hard-coded here.
abstract contract OmegaDeployBase is Script {
    /// @dev All deployed addresses. A skipped part stays address(0).
    struct Deployment {
        address assetRegistry;
        address feeCollector;
        address revenueRouter;
        address buybackReserve;
        address rewardDistributor;
        address teamTreasuryLedger;
        address burnVerifier;
        address buybackExecutor;
        address eligibilityAdapter;
        address mldsaVerifier;
        address vaultFactory;
        address swapFeeAdapter;
        address poolRegistry;
        address withdrawVerifier;
        address poseidon1;
        address poseidon2;
        address poseidon3;
        address privacyPoolRegistry;
        address privacyPoolFactory;
        address withdrawPQVerifier; // PLONK verifier of the PQ-bound withdraw circuit (QuantumAuth pools)
        address ragequitVerifier; // PLONK verifier of the classical ragequit circuit (revision 2, RT2-P-07)
        address pqAuthVerifier; // ML-DSA verifier used by QuantumAuth pools (the vault MLDSA65Verifier when deployed)
        address quantumPoolFactory; // PrivacyPoolRegistry.QUANTUM_FACTORY
        address shieldedSwapAdapter; // privacy.shieldedActions (no owner, no roles)
        address shieldedSendAdapter;
        address shieldedBridgeAdapter;
        address shieldedBatchSwap; // zero when privacy.shieldedActions.batchSwap is false
        address feeConfig; // OmegaFeeConfig (fees.deploy); zero when not deployed
        address privacyFeeSink; // OmegaFeeSink: pool deposit fees + shielded-action fees → FeeCollector
        address bridgeFeeSink; // OmegaFeeSink: fast-bridge integrator fees → FeeCollector (OmegaFeeConfig.feeRecipient)
        address universalSwapAdapter; // OmegaUniversalSwapAdapter (dex.universal.deploy); zero when not deployed
        address ponsV2Venue; // OmegaPonsV2Venue (dex.universal.ponsV2Factory non-zero); no owner, no roles
        address paymentsFeeSink; // OmegaFeeSink: stealth / public send, HoodLock and vault fees → FeeCollector
        address acrossFeeWrapper; // OmegaAcrossFeeWrapper (fees.wrappers.deploy); no owner, no roles
        address canonicalWithdrawFeeWrapper; // OmegaCanonicalWithdrawFeeWrapper; no owner, no roles
        address transferFeeRouter; // OmegaTransferFeeRouter; no owner, no roles
    }

    /// Poseidon([1, 2]) over BN254 with the circomlib constants (published circomlib test value).
    uint256 internal constant POSEIDON2_1_2 = 0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a;

    string internal cfg;
    address internal deployer;
    bool internal requireContractRoles;

    uint256 internal checkFailures;
    uint256 internal checkPasses;

    error Config(string reason);
    error ExternalCheckFailed(string what);
    error DeployerStillHoldsRole(address target, bytes32 role);
    error ChecksFailed(uint256 failures);

    // =============================================================== config

    function _loadConfig() internal {
        string memory path = vm.envOr("OMEGA_DEPLOY_CONFIG", string("deploy/mainnet.config.json"));
        cfg = vm.readFile(path);
        uint256 cid = vm.parseJsonUint(cfg, ".chainId");
        if (cid != block.chainid) revert Config("config chainId differs from the connected chain");
        deployer = vm.parseJsonAddress(cfg, ".deployer");
        if (deployer == address(0)) revert Config("deployer is zero: set it to the address of your hardware wallet / keystore");
        requireContractRoles = vm.parseJsonBool(cfg, ".requireContractRoles");
        console2.log("config", path);
        console2.log("chain", block.chainid);
        console2.log("deployer (config)", deployer);
    }

    function _flag(string memory key) internal view returns (bool) {
        return vm.parseJsonBool(cfg, key);
    }

    // =============================================================== privacy PLONK setup

    /// blake2b-512 of powersOfTau28_hez_final_15.ptau as published in the snarkjs README (public Hermez ceremony,
    /// 54 contributions + random beacon); also pinned in circuits/scripts/build.sh and script/deploy/plan-privacy.mjs.
    string internal constant PLONK_PTAU_BLAKE2B =
        "982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e";
    /// sha256 of the deterministic `snarkjs plonk setup` zkeys (circuits/build/<circuit>.zkey, rebuilt from the
    /// committed r1cs + the ptau above by scripts/build.sh and by plan-privacy.mjs before any plan).
    string internal constant ZKEY_SHA256_WITHDRAW = "75260778450f9bbd73941e2e6dc21f200466f205df1cd80584f01407f9b7ebd5";
    string internal constant ZKEY_SHA256_WITHDRAW_PQ = "45a0b47375a79ae944f469c7ef17591ecc7c43b62a69e1fc4f43a7efd14448e8";
    string internal constant ZKEY_SHA256_RAGEQUIT = "180dd8ca07a7efb01b5bd09ae40f54e59da1d83e2d461f1f55515c8e19ce0f1c";

    /// @notice Gate for deploying the privacy verifiers (PLONK, universal setup; there is no setup secret, so no
    ///         party can forge proofs). Requires:
    ///           - config `.privacy.setup.ptauBlake2b` == the published Hermez ptau hash (when `requireConfig` or
    ///             when the key exists), and `.privacy.setup.zkeySha256.{withdraw,withdrawPQ,ragequit}` == the pinned
    ///             zkey hashes;
    ///           - each committed verifier in src/privacy/generated (the code `new` deploys) records that ptau hash and
    ///             its zkey hash in its generator header, and carries the generator's public-signal field checks
    ///             (verifyProof is false for any public signal >= r).
    function _checkPlonkSetup(bool requireConfig) internal view {
        if (requireConfig || vm.keyExistsJson(cfg, ".privacy.setup")) {
            if (!vm.keyExistsJson(cfg, ".privacy.setup.ptauBlake2b")) {
                revert Config("privacy.setup.ptauBlake2b missing: set it to the published Hermez powersOfTau28_hez_final_15 blake2b");
            }
            if (keccak256(bytes(vm.parseJsonString(cfg, ".privacy.setup.ptauBlake2b"))) != keccak256(bytes(PLONK_PTAU_BLAKE2B))) {
                revert Config("privacy.setup.ptauBlake2b is not the published Hermez powersOfTau28_hez_final_15 hash");
            }
            string[3] memory ids = ["withdraw", "withdrawPQ", "ragequit"];
            string[3] memory want = [ZKEY_SHA256_WITHDRAW, ZKEY_SHA256_WITHDRAW_PQ, ZKEY_SHA256_RAGEQUIT];
            for (uint256 i = 0; i < 3; ++i) {
                string memory k = string.concat(".privacy.setup.zkeySha256.", ids[i]);
                if (!vm.keyExistsJson(cfg, k) || keccak256(bytes(vm.parseJsonString(cfg, k))) != keccak256(bytes(want[i]))) {
                    revert Config(string.concat("privacy.setup.zkeySha256.", ids[i], " differs from the pinned PLONK zkey hash"));
                }
            }
        }
        _checkGeneratedVerifier("WithdrawVerifier", ZKEY_SHA256_WITHDRAW, 6);
        _checkGeneratedVerifier("WithdrawPQVerifier", ZKEY_SHA256_WITHDRAW_PQ, 7);
        _checkGeneratedVerifier("RagequitVerifier", ZKEY_SHA256_RAGEQUIT, 5);
        console2.log("privacy setup ok: PLONK over the public Hermez ptau, zkeys pinned, verifiers bound public signals < r");
    }

    function _checkGeneratedVerifier(string memory name, string memory zkeySha, uint256 nPub) internal view {
        string memory src = vm.readFile(string.concat("src/privacy/generated/", name, ".sol"));
        if (!vm.contains(src, string.concat("(ptau blake2b ", PLONK_PTAU_BLAKE2B, ")"))) {
            revert Config(string.concat(name, ".sol: generator header does not record the Hermez ptau hash"));
        }
        if (!vm.contains(src, string.concat("zkey sha256: ", zkeySha))) {
            revert Config(string.concat(name, ".sol: generator header does not record the pinned zkey hash"));
        }
        for (uint256 i = 0; i < nPub; ++i) {
            if (!vm.contains(src, string.concat("checkField(calldataload(add(_pubSignals, ", vm.toString(i * 32), ")))"))) {
                revert Config(string.concat(name, ".sol: missing the public-signal field check (regenerate with circuits/scripts/export-solidity.js)"));
            }
        }
    }

    function _u(string memory key) internal view returns (uint256) {
        return vm.parseJsonUint(cfg, key);
    }

    function _a(string memory key) internal view returns (address) {
        return vm.parseJsonAddress(cfg, key);
    }

    /// @notice A role holder from config: non-zero, never the deployer, and (if requireContractRoles) a contract.
    function _role(string memory name) internal view returns (address a) {
        a = vm.parseJsonAddress(cfg, string.concat(".roles.", name));
        if (a == address(0)) revert Config(string.concat("roles.", name, " is zero"));
        if (a == deployer) revert Config(string.concat("roles.", name, " equals the deployer"));
        if (requireContractRoles && a.code.length == 0) {
            revert Config(string.concat("roles.", name, " has no code on this chain (expected a Safe multisig)"));
        }
    }

    // =============================================================== external validation

    function _call(address target, bytes memory data) internal view returns (bool ok, bytes memory ret) {
        (ok, ret) = target.staticcall(data);
    }

    function _word(address target, bytes memory data, string memory what) internal view returns (uint256) {
        (bool ok, bytes memory ret) = target.staticcall(data);
        if (!ok || ret.length < 32) revert ExternalCheckFailed(what);
        return abi.decode(ret, (uint256));
    }

    function _requireCode(address a, string memory what) internal view {
        if (a == address(0) || a.code.length == 0) revert ExternalCheckFailed(string.concat(what, ": no code"));
    }

    function _validateUniswap(address factory, address router, address weth) internal view {
        _requireCode(factory, "uniswapV3Factory");
        _requireCode(router, "swapRouter02");
        _requireCode(weth, "weth");
        bytes4 sel = bytes4(keccak256("feeAmountTickSpacing(uint24)"));
        if (_word(factory, abi.encodeWithSelector(sel, uint24(500)), "factory.feeAmountTickSpacing(500)") != 10) {
            revert ExternalCheckFailed("factory: fee 500 tick spacing != 10");
        }
        if (_word(factory, abi.encodeWithSelector(sel, uint24(3000)), "factory.feeAmountTickSpacing(3000)") != 60) {
            revert ExternalCheckFailed("factory: fee 3000 tick spacing != 60");
        }
        _word(factory, abi.encodeWithSignature("owner()"), "factory.owner()");
        if (address(uint160(_word(router, abi.encodeWithSignature("factory()"), "router.factory()"))) != factory) {
            revert ExternalCheckFailed("swapRouter02.factory() != config uniswapV3Factory");
        }
        if (address(uint160(_word(router, abi.encodeWithSignature("WETH9()"), "router.WETH9()"))) != weth) {
            revert ExternalCheckFailed("swapRouter02.WETH9() != config weth");
        }
        if (_word(weth, abi.encodeWithSignature("decimals()"), "weth.decimals()") != 18) {
            revert ExternalCheckFailed("weth decimals != 18");
        }
        _word(weth, abi.encodeWithSignature("totalSupply()"), "weth.totalSupply()");
        console2.log("external ok: Uniswap v3 factory / SwapRouter02 / WETH");
    }

    /// @dev Read-only probe of the deployed HoodLock RobinhoodLocker. Omega never writes to it.
    function _validateLocker(address locker) internal view {
        _requireCode(locker, "hoodlockLocker");
        _word(locker, abi.encodeWithSignature("nextLockId()"), "locker.nextLockId()");
        (bool ok, bytes memory ret) = _call(locker, abi.encodeWithSignature("locks(uint256)", uint256(0)));
        if (!ok || ret.length != 160) revert ExternalCheckFailed("locker.locks(uint256) shape");
        console2.log("external ok: HoodLock RobinhoodLocker (read-only)");
    }

    function _validateErc20(address token, string memory what) internal view returns (uint256 decimals) {
        _requireCode(token, what);
        _word(token, abi.encodeWithSignature("totalSupply()"), string.concat(what, ".totalSupply()"));
        _word(token, abi.encodeWithSignature("balanceOf(address)", address(0xdead)), string.concat(what, ".balanceOf()"));
        decimals = _word(token, abi.encodeWithSignature("decimals()"), string.concat(what, ".decimals()"));
    }

    // =============================================================== shielded actions (privacy.shieldedActions)

    string internal constant SA = ".privacy.shieldedActions.";
    address internal constant ARBSYS = address(0x64);
    bytes32 internal constant ANNOUNCEMENT_TOPIC = keccak256("Announcement(uint256,address,address,bytes,bytes)");

    function _why(string memory why) internal pure returns (string memory) {
        return bytes(why).length == 0 ? "" : string.concat(": ", why);
    }

    function _sa(string memory k) internal pure returns (string memory) {
        return string.concat(SA, k);
    }

    /// @notice True when the config asks for the shielded-action contracts (absent section = false).
    function _shieldedWanted() internal view returns (bool) {
        return vm.keyExistsJson(cfg, ".privacy.shieldedActions") && _flag(_sa("deploy"));
    }

    /// @notice True unless the config sets privacy.shieldedActions.bridgeAdapter to false (absent key = true, so
    ///         Robinhood Chain configs behave as before). ShieldedBridgeAdapter is Arbitrum-only (ArbSys 0x64,
    ///         L2GatewayRouter): chains without them (Base) set the flag to false and get no bridge adapter.
    function _bridgeAdapterWanted() internal view returns (bool) {
        return !vm.keyExistsJson(cfg, string.concat(SA, "bridgeAdapter")) || _flag(_sa("bridgeAdapter"));
    }

    /// @dev Interface probe of the ERC-5564 announcer singleton. It has no view function, so the probe makes one
    ///      `announce` call in the script's LOCAL simulation (pranked synthetic caller, outside any broadcast block:
    ///      never sent) and checks that
    ///      exactly one standard `Announcement` event comes back with the expected indexed fields and data.
    function _probeAnnouncer(address a) internal returns (bool, string memory) {
        if (a.code.length == 0) return (false, "no code");
        address stealth = address(uint160(uint256(keccak256("omega.deploy.probe.stealth"))));
        bytes memory eph = abi.encodePacked(bytes1(0x02), keccak256("omega.deploy.probe.ephemeral"));
        bytes memory meta = hex"00eeeeeeee";
        address caller = address(uint160(uint256(keccak256("omega.deploy.probe.caller"))));
        vm.recordLogs();
        vm.prank(caller);
        (bool ok,) = a.call(abi.encodeWithSignature("announce(uint256,address,bytes,bytes)", uint256(1), stealth, eph, meta));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (!ok) return (false, "announce() reverted");
        if (logs.length != 1 || logs[0].emitter != a || logs[0].topics.length != 4) return (false, "not exactly one Announcement log");
        Vm.Log memory l = logs[0];
        if (
            l.topics[0] != ANNOUNCEMENT_TOPIC || uint256(l.topics[1]) != 1 || l.topics[2] != bytes32(uint256(uint160(stealth)))
                || l.topics[3] != bytes32(uint256(uint160(caller)))
        ) return (false, "Announcement topics differ from ERC-5564");
        (bytes memory e2, bytes memory m2) = abi.decode(l.data, (bytes, bytes));
        if (keccak256(e2) != keccak256(eph) || keccak256(m2) != keccak256(meta)) return (false, "Announcement data differs");
        return (true, "");
    }

    /// @dev Read-only probe of the child-chain L2GatewayRouter: it must route the configured L1 WETH to the configured
    ///      L2 WETH through a gateway with code, and point back at the configured L1GatewayRouter.
    function _probeGateway(address r, address l1Router, address l1Weth, address weth)
        internal
        view
        returns (bool, string memory)
    {
        if (r.code.length == 0) return (false, "no code");
        if (l1Router == address(0) || l1Weth == address(0)) return (false, "l1GatewayRouter / l1Weth not set");
        (bool ok, bytes memory ret) = r.staticcall(abi.encodeWithSignature("calculateL2TokenAddress(address)", l1Weth));
        if (!ok || ret.length < 32 || abi.decode(ret, (address)) != weth) return (false, "calculateL2TokenAddress(l1Weth) != weth");
        (ok, ret) = r.staticcall(abi.encodeWithSignature("getGateway(address)", l1Weth));
        if (!ok || ret.length < 32 || abi.decode(ret, (address)).code.length == 0) return (false, "getGateway(l1Weth) has no code");
        (ok, ret) = r.staticcall(abi.encodeWithSignature("counterpartGateway()"));
        if (!ok || ret.length < 32 || abi.decode(ret, (address)) != l1Router) return (false, "counterpartGateway() != l1GatewayRouter");
        (ok, ret) = r.staticcall(abi.encodeWithSignature("defaultGateway()"));
        if (!ok || ret.length < 32 || abi.decode(ret, (address)).code.length == 0) return (false, "defaultGateway() has no code");
        return (true, "");
    }

    /// @dev ArbSys precompile (0x64, hard-coded in ShieldedBridgeAdapter): arbChainID() must equal this chain.
    function _probeArbSys() internal view returns (bool) {
        (bool ok, bytes memory ret) = ARBSYS.staticcall(abi.encodeWithSignature("arbChainID()"));
        return ok && ret.length >= 32 && abi.decode(ret, (uint256)) == block.chainid;
    }

    /// @notice Pre-deploy validation of everything the shielded-action contracts depend on outside this deployment.
    ///         Reverts on the first problem, before any transaction.
    function _validateShieldedExternals() internal {
        address ann = _a(_sa("erc5564Announcer"));
        if (ann != address(0)) {
            (bool ok, string memory why) = _probeAnnouncer(ann);
            if (!ok) revert ExternalCheckFailed(string.concat("privacy.shieldedActions.erc5564Announcer: ", why));
        } else {
            console2.log("NOTE shielded send: no ERC-5564 announcer configured; the adapter emits Announcement itself");
        }
        if (_bridgeAdapterWanted()) {
            address gw = _a(_sa("l2GatewayRouter"));
            if (gw != address(0)) {
                (bool ok, string memory why) =
                    _probeGateway(gw, _a(_sa("l1GatewayRouter")), _a(_sa("l1Weth")), _a(".external.weth"));
                if (!ok) revert ExternalCheckFailed(string.concat("privacy.shieldedActions.l2GatewayRouter: ", why));
            } else {
                console2.log("NOTE shielded bridge: l2GatewayRouter is zero, ERC-20 bridge-out disabled (ETH only)");
            }
            if (_flag(_sa("requireArbSys"))) {
                if (!_probeArbSys()) revert ExternalCheckFailed("ArbSys(0x64).arbChainID() != chain id");
            } else {
                console2.log("WARNING ArbSys probe skipped (privacy.shieldedActions.requireArbSys=false): local fork without ArbOS precompiles only");
            }
        } else {
            console2.log("NOTE shielded bridge: privacy.shieldedActions.bridgeAdapter=false, no ShieldedBridgeAdapter on this chain (it needs Arbitrum's ArbSys 0x64 and L2GatewayRouter); ArbSys / gateway probes not run");
        }
        if (_flag(_sa("batchSwap"))) {
            uint256 e = _u(_sa("batchEpochLength"));
            uint256 r = _u(_sa("batchRefundDelay"));
            if (e < 1 minutes || e > 1 days || r < e || r > 7 days) {
                revert Config("privacy.shieldedActions: batchEpochLength must be 60..86400 s and batchRefundDelay epochLength..7 days");
            }
        }
        console2.log("external ok: shielded-action dependencies (announcer / gateway router / ArbSys)");
    }

    /// @notice Deploy the shielded-action contracts on top of an existing PrivacyPoolRegistry and OmegaSwapFeeAdapter.
    ///         Must run inside a broadcast block. None of them has an owner, a role or a sweep; nothing to hand off.
    function _deployShieldedContracts(Deployment memory dd) internal returns (Deployment memory) {
        if (dd.privacyPoolRegistry == address(0)) revert Config("privacy.shieldedActions needs a PrivacyPoolRegistry");
        if (dd.swapFeeAdapter == address(0)) revert Config("privacy.shieldedActions needs the OmegaSwapFeeAdapter (deploy.dex)");
        console2.log("NOTE shielded actions: they spend notes verified by the PLONK verifiers (public Hermez ptau, no setup secret).");
        IShieldedReg reg = IShieldedReg(dd.privacyPoolRegistry);
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(dd.swapFeeAdapter);
        // Governed Omega fees (docs/economics/fees.md) when OmegaFeeConfig was deployed; else no adapter fee.
        IOmegaFeeConfig fc = IOmegaFeeConfig(dd.feeConfig);
        address fs = dd.feeConfig == address(0) ? address(0) : dd.privacyFeeSink;
        dd.shieldedSwapAdapter = address(new ShieldedSwapAdapter(reg, fa, _a(".external.weth"), fc, fs));
        dd.shieldedSendAdapter = address(new ShieldedSendAdapter(reg, IAnnouncer(_a(_sa("erc5564Announcer"))), fc, fs));
        dd.shieldedBridgeAdapter = address(new ShieldedBridgeAdapter(reg, IGatewayRouter(_a(_sa("l2GatewayRouter"))), fc, fs));
        if (_flag(_sa("batchSwap"))) {
            dd.shieldedBatchSwap = address(
                new ShieldedBatchSwap(reg, fa, uint64(_u(_sa("batchEpochLength"))), uint64(_u(_sa("batchRefundDelay"))))
            );
        }
        return dd;
    }

    /// @dev True if `a` answers any owner / admin / role / pause getter. The shielded contracts must answer none.
    function _hasAdminSurface(address a) internal view returns (bool) {
        bytes[7] memory calls = [
            abi.encodeWithSignature("owner()"),
            abi.encodeWithSignature("pendingOwner()"),
            abi.encodeWithSignature("admin()"),
            abi.encodeWithSignature("guardian()"),
            abi.encodeWithSignature("DEFAULT_ADMIN_ROLE()"),
            abi.encodeWithSignature("hasRole(bytes32,address)", bytes32(0), deployer),
            abi.encodeWithSignature("paused()")
        ];
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool ok,) = a.staticcall(calls[i]);
            if (ok) return true;
        }
        return false;
    }

    function _shieldedTokens() internal view returns (address[] memory t) {
        address[] memory erc20s = vm.parseJsonAddressArray(cfg, ".economics.erc20FeeAssets");
        t = new address[](erc20s.length + 1);
        t[0] = _a(".external.weth");
        for (uint256 i = 0; i < erc20s.length; ++i) t[i + 1] = erc20s[i];
    }

    function _checkEmpty(address a, string memory name) internal {
        address[] memory t = _shieldedTokens();
        bool empty = a.balance == 0;
        for (uint256 i = 0; i < t.length; ++i) {
            (bool ok, bytes memory ret) = t[i].staticcall(abi.encodeWithSignature("balanceOf(address)", a));
            empty = empty && ok && ret.length >= 32 && abi.decode(ret, (uint256)) == 0;
        }
        // RT2-D-01: anyone can send 1 wei to the deployer's precomputed CREATE addresses before or during the
        // deployment, so a non-zero balance must not fail the run (that made the whole deployment refusable at no
        // cost). These contracts credit a stray balance to nobody (every amount is a before/after delta).
        if (empty) _check(true, string.concat(name, ": zero ETH / WETH / fee-asset balance"));
        else console2.log(string.concat("NOTE ", name, ": holds a balance it did not create (a donation to a precomputed address; harmless, credited to nobody)"));
    }

    function _checkShieldedCommon(address a, string memory name, address registry) internal {
        _check(address(ShieldedSendAdapter(payable(a)).POOL_REGISTRY()) == registry, string.concat(name, ".POOL_REGISTRY == PrivacyPoolRegistry"));
        _check(!_hasAdminSurface(a), string.concat(name, ": no owner / admin / role / pause function answers"));
        _checkEmpty(a, name);
    }

    /// @notice Wiring, no-admin and empty-balance checks of the shielded-action contracts, plus the external probes.
    function _checkShielded(Deployment memory d) internal {
        bool any = d.shieldedSwapAdapter != address(0) || d.shieldedSendAdapter != address(0)
            || d.shieldedBridgeAdapter != address(0) || d.shieldedBatchSwap != address(0);
        if (!any) {
            if (_shieldedWanted()) _check(false, "privacy.shieldedActions.deploy is true but no shielded contract is in the deployment file");
            return;
        }
        _check(d.privacyPoolRegistry != address(0) && d.swapFeeAdapter != address(0), "shielded actions: registry and fee adapter deployed");
        _check(
            d.shieldedSwapAdapter != address(0) && d.shieldedSendAdapter != address(0) && d.shieldedBridgeAdapter != address(0),
            "shielded actions: swap, send and bridge adapters all present"
        );
        if (d.shieldedSwapAdapter != address(0)) {
            ShieldedSwapAdapter s = ShieldedSwapAdapter(payable(d.shieldedSwapAdapter));
            _checkShieldedCommon(address(s), "ShieldedSwapAdapter", d.privacyPoolRegistry);
            _check(address(s.FEE_ADAPTER()) == d.swapFeeAdapter, "ShieldedSwapAdapter.FEE_ADAPTER == OmegaSwapFeeAdapter");
            _check(s.WETH() == _a(".external.weth"), "ShieldedSwapAdapter.WETH == config weth");
        }
        if (d.shieldedSendAdapter != address(0)) {
            ShieldedSendAdapter s = ShieldedSendAdapter(payable(d.shieldedSendAdapter));
            _checkShieldedCommon(address(s), "ShieldedSendAdapter", d.privacyPoolRegistry);
            address ann = _a(_sa("erc5564Announcer"));
            _check(address(s.ANNOUNCER()) == ann, "ShieldedSendAdapter.ANNOUNCER == config erc5564Announcer");
            _check(s.STEALTH_SCHEME_ID() == 1, "ShieldedSendAdapter.STEALTH_SCHEME_ID == 1 (secp256k1 + view tags)");
            if (ann != address(0)) {
                (bool ok, string memory why) = _probeAnnouncer(ann);
                _check(ok, string.concat("ERC-5564 announcer answers announce() with the standard event (simulated)", _why(why)));
            }
        }
        if (d.shieldedBridgeAdapter != address(0)) {
            ShieldedBridgeAdapter b = ShieldedBridgeAdapter(payable(d.shieldedBridgeAdapter));
            _checkShieldedCommon(address(b), "ShieldedBridgeAdapter", d.privacyPoolRegistry);
            address gw = _a(_sa("l2GatewayRouter"));
            _check(address(b.GATEWAY_ROUTER()) == gw, "ShieldedBridgeAdapter.GATEWAY_ROUTER == config l2GatewayRouter");
            _check(b.ARBSYS() == ARBSYS, "ShieldedBridgeAdapter.ARBSYS == 0x64");
            if (gw != address(0)) {
                (bool ok, string memory why) = _probeGateway(gw, _a(_sa("l1GatewayRouter")), _a(_sa("l1Weth")), _a(".external.weth"));
                _check(ok, string.concat("L2GatewayRouter routes L1 WETH to config weth, counterpart == l1GatewayRouter", _why(why)));
            }
            if (_flag(_sa("requireArbSys"))) {
                _check(_probeArbSys(), "ArbSys(0x64).arbChainID() == chain id");
            } else {
                console2.log("SKIP ArbSys(0x64) probe: privacy.shieldedActions.requireArbSys=false (local fork only)");
            }
        }
        if (d.shieldedBatchSwap != address(0)) {
            ShieldedBatchSwap x = ShieldedBatchSwap(d.shieldedBatchSwap);
            _check(address(x.POOL_REGISTRY()) == d.privacyPoolRegistry, "ShieldedBatchSwap.POOL_REGISTRY == PrivacyPoolRegistry");
            _check(address(x.FEE_ADAPTER()) == d.swapFeeAdapter, "ShieldedBatchSwap.FEE_ADAPTER == OmegaSwapFeeAdapter");
            _check(
                x.EPOCH_LENGTH() == _u(_sa("batchEpochLength")) && x.REFUND_DELAY() == _u(_sa("batchRefundDelay")),
                "ShieldedBatchSwap.EPOCH_LENGTH / REFUND_DELAY == config"
            );
            _check(!_hasAdminSurface(address(x)), "ShieldedBatchSwap: no owner / admin / role / pause function answers");
            address[] memory t = _shieldedTokens();
            bool none = true;
            for (uint256 i = 0; i < t.length; ++i) none = none && x.escrowed(t[i]) == 0;
            _check(none, "ShieldedBatchSwap: nothing escrowed (fresh deployment; non-zero is expected once intents exist)");
            _checkEmpty(address(x), "ShieldedBatchSwap");
        } else if (_shieldedWanted() && _flag(_sa("batchSwap"))) {
            _check(false, "ShieldedBatchSwap missing although privacy.shieldedActions.batchSwap is true");
        }
    }

    // =============================================================== governed fees (fees.*, docs/economics/fees.md)

    /// Product ids of OmegaFeeConfig, in the order of the config template's `fees.starting` object.
    function _feeProductNames() internal pure returns (string[13] memory) {
        return [
            "SWAP_STANDARD",
            "SWAP_STABLE",
            "SWAP_SHIELDED",
            "POOL_DEPOSIT",
            "RELAY_MARGIN",
            "BRIDGE_FAST",
            "BRIDGE_OFFICIAL",
            "BRIDGE_ACROSS",
            "STEALTH_SEND",
            "PUBLIC_SEND",
            "HOODLOCK_LOCK",
            "VAULT_CREATE",
            "VAULT_WITHDRAW"
        ];
    }

    /// @notice True when the config asks for OmegaFeeConfig + fee sinks (absent section = false).
    function _feesWanted() internal view returns (bool) {
        return vm.keyExistsJson(cfg, ".fees") && _flag(".fees.deploy");
    }

    function _startingFee(string memory name) internal view returns (uint16 bps) {
        uint256 v = _u(string.concat(".fees.starting.", name));
        if (v > 100) revert Config(string.concat("fees.starting.", name, " is above the 1% hard ceiling (100 bps)"));
        bps = uint16(v);
    }

    /// @notice Deploy the two OmegaFeeSinks and OmegaFeeConfig. Needs the FeeCollector (deployer still its admin) and
    ///         must run inside a broadcast block. OmegaFeeConfig is owned by roles.feeOwner from construction (no
    ///         deployer ownership at any time); the sinks have no owner at all.
    function _deployFeeContracts(Deployment memory dd) internal returns (Deployment memory) {
        if (dd.feeCollector == address(0)) revert Config("fees.deploy needs deploy.economics (FeeCollector) in the same run");
        FeeCollector collector = FeeCollector(payable(dd.feeCollector));
        bytes32 privacyPid = keccak256(bytes(vm.parseJsonString(cfg, ".fees.privacyProductName")));
        bytes32 bridgePid = keccak256(bytes(vm.parseJsonString(cfg, ".fees.bridgeProductName")));
        bytes32 meta = vm.parseJsonBytes32(cfg, ".fees.productMetadataHash");
        OmegaFeeSink ps = new OmegaFeeSink(collector, privacyPid);
        OmegaFeeSink bs = new OmegaFeeSink(collector, bridgePid);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), deployer);
        collector.registerProduct(privacyPid, address(ps), meta);
        collector.registerProduct(bridgePid, address(bs), meta);
        if (_paymentsSinkWanted()) {
            bytes32 payPid = keccak256(bytes(vm.parseJsonString(cfg, ".fees.paymentsProductName")));
            OmegaFeeSink pay = new OmegaFeeSink(collector, payPid);
            collector.registerProduct(payPid, address(pay), meta);
            dd.paymentsFeeSink = address(pay);
        }
        collector.renounceRole(collector.PRODUCT_MANAGER_ROLE());

        string[13] memory names = _feeProductNames();
        bytes32[] memory pids = new bytes32[](13);
        uint16[] memory bps = new uint16[](13);
        for (uint256 i = 0; i < 13; ++i) {
            pids[i] = keccak256(bytes(names[i]));
            bps[i] = _startingFee(names[i]);
        }
        address[] memory stables = vm.parseJsonAddressArray(cfg, ".fees.stableTokens");
        OmegaFeeConfig fc =
            new OmegaFeeConfig(_role("feeOwner"), _role("feeGuardian"), _bridgeFeeRecipient(address(bs)), pids, bps, stables);
        dd.feeConfig = address(fc);
        dd.privacyFeeSink = address(ps);
        dd.bridgeFeeSink = address(bs);
        return dd;
    }

    /// @notice Where partner bridges pay the BRIDGE_FAST app fee (OmegaFeeConfig.feeRecipient). Default: the bridge
    ///         OmegaFeeSink, for partners that pay on chain. Relay credits app fees to an off-chain balance that only
    ///         the recipient wallet can claim, so `.fees.bridgeFeeRecipient` may name the fee multisig instead; it
    ///         then claims and deposits into the bridge sink, which flushes into the FeeCollector (docs/economics/fees.md).
    function _bridgeFeeRecipient(address sink) internal view returns (address r) {
        if (vm.keyExistsJson(cfg, ".fees.bridgeFeeRecipient")) r = vm.parseJsonAddress(cfg, ".fees.bridgeFeeRecipient");
        if (r == address(0)) r = sink;
        require(r != deployer, "fees.bridgeFeeRecipient must not be the deployer");
    }

    /// @notice Fee table, sinks and every consumer point where they must. Only rates up to the hard ceiling.
    function _checkFees(Deployment memory d) internal {
        if (d.feeConfig == address(0)) {
            if (_feesWanted()) _check(false, "fees.deploy is true but no OmegaFeeConfig is in the deployment file");
            return;
        }
        OmegaFeeConfig fc = OmegaFeeConfig(d.feeConfig);
        _check(fc.owner() == _role("feeOwner"), "OmegaFeeConfig.owner == roles.feeOwner");
        _check(fc.owner() != deployer && fc.pendingOwner() != deployer, "OmegaFeeConfig: deployer is not owner / pendingOwner");
        _check(fc.guardian() == _role("feeGuardian") && fc.guardian() != deployer, "OmegaFeeConfig.guardian == roles.feeGuardian");
        _check(fc.MAX_FEE_BPS() == 100, "OmegaFeeConfig.MAX_FEE_BPS == 100 (1% hard ceiling)");
        _check(fc.timelock() >= fc.MIN_TIMELOCK() && fc.timelock() <= fc.MAX_TIMELOCK(), "OmegaFeeConfig.timelock within [24h, 14d]");
        _check(
            fc.feeRecipient() == _bridgeFeeRecipient(d.bridgeFeeSink),
            "OmegaFeeConfig.feeRecipient == fees.bridgeFeeRecipient (default: bridge OmegaFeeSink)"
        );
        string[13] memory names = _feeProductNames();
        for (uint256 i = 0; i < 13; ++i) {
            bytes32 pid = keccak256(bytes(names[i]));
            uint16 live = fc.feeBps(pid);
            _check(live <= 100, string.concat("fee <= 1%: ", names[i]));
            if (_feesWanted()) {
                (, uint64 eta) = fc.pendingFee(pid);
                string memory l = string.concat("fee ", names[i], " == config fees.starting (or a public queued change)");
                _check(live == _startingFee(names[i]) || eta != 0, l);
            }
        }
        if (_feesWanted()) {
            address[] memory stables = vm.parseJsonAddressArray(cfg, ".fees.stableTokens");
            for (uint256 i = 0; i < stables.length; ++i) {
                _check(fc.isStable(stables[i]), string.concat("stable token in SWAP_STABLE set: ", vm.toString(stables[i])));
            }
            if (d.swapFeeAdapter != address(0)) {
                _check(
                    OmegaSwapFeeAdapter(d.swapFeeAdapter).FEE_BPS() <= fc.feeBps(keccak256("SWAP_SHIELDED")),
                    "legacy OmegaSwapFeeAdapter.FEE_BPS <= SWAP_SHIELDED (shielded surcharge is the difference)"
                );
            }
        }
        _checkSink(d.privacyFeeSink, d.feeCollector, ".fees.privacyProductName", "privacy OmegaFeeSink");
        _checkSink(d.bridgeFeeSink, d.feeCollector, ".fees.bridgeProductName", "bridge OmegaFeeSink");
        if (_paymentsSinkWanted() || d.paymentsFeeSink != address(0)) {
            _checkSink(d.paymentsFeeSink, d.feeCollector, ".fees.paymentsProductName", "payments OmegaFeeSink");
        }
        if (d.privacyPoolRegistry != address(0)) {
            PrivacyPoolRegistry p = PrivacyPoolRegistry(d.privacyPoolRegistry);
            _check(
                p.FEE_CONFIG() == d.feeConfig && p.GOVERNED_FEE_SINK() == d.privacyFeeSink,
                "PrivacyPoolRegistry: governed pools (FEE_CONFIG, GOVERNED_FEE_SINK)"
            );
        }
        address[3] memory sa = [d.shieldedSwapAdapter, d.shieldedSendAdapter, d.shieldedBridgeAdapter];
        string[3] memory sn = ["ShieldedSwapAdapter", "ShieldedSendAdapter", "ShieldedBridgeAdapter"];
        for (uint256 i = 0; i < 3; ++i) {
            if (sa[i] == address(0)) continue;
            ShieldedSendAdapter s = ShieldedSendAdapter(payable(sa[i]));
            _check(
                address(s.FEE_CONFIG()) == d.feeConfig && s.FEE_SINK() == d.privacyFeeSink,
                string.concat(sn[i], ".FEE_CONFIG / FEE_SINK == OmegaFeeConfig / privacy OmegaFeeSink")
            );
        }
    }

    function _checkSink(address sink, address collector, string memory nameKey, string memory label) internal {
        if (sink == address(0)) {
            _check(false, string.concat(label, " deployed"));
            return;
        }
        OmegaFeeSink s = OmegaFeeSink(payable(sink));
        bytes32 pid = _feesWanted() ? keccak256(bytes(vm.parseJsonString(cfg, nameKey))) : s.PRODUCT_ID();
        _check(address(s.COLLECTOR()) == collector, string.concat(label, ".COLLECTOR == FeeCollector"));
        _check(s.PRODUCT_ID() == pid, string.concat(label, ".PRODUCT_ID == keccak(config product name)"));
        FeeCollector.Product memory p = FeeCollector(payable(collector)).getProduct(pid);
        _check(p.adapter == sink && p.active, string.concat(label, ": FeeCollector product registered to it and active"));
        _check(!_hasAdminSurface(sink), string.concat(label, ": no owner / admin / role / pause function answers"));
    }

    // =============================================================== fee wrappers (fees.wrappers, docs/economics/fees.md §8)

    string internal constant FW = ".fees.wrappers.";

    function _fw(string memory k) internal pure returns (string memory) {
        return string.concat(FW, k);
    }

    /// @notice True when the config names a payments sink (absent key = older config: no payments sink).
    function _paymentsSinkWanted() internal view returns (bool) {
        return _feesWanted() && vm.keyExistsJson(cfg, ".fees.paymentsProductName");
    }

    /// @notice True when the config asks for the 4663 fee wrappers (absent section = false).
    function _wrappersWanted() internal view returns (bool) {
        return _paymentsSinkWanted() && vm.keyExistsJson(cfg, ".fees.wrappers") && _flag(_fw("deploy"));
    }

    /// @dev Read-only probe of the Across SpokePool: right chain, wrapped native = config WETH, deposits not paused.
    function _probeSpokePool(address sp, address weth) internal view returns (bool, string memory) {
        if (sp.code.length == 0) return (false, "no code");
        (bool ok, bytes memory ret) = sp.staticcall(abi.encodeWithSignature("chainId()"));
        if (!ok || ret.length < 32 || abi.decode(ret, (uint256)) != block.chainid) return (false, "chainId() != this chain");
        (ok, ret) = sp.staticcall(abi.encodeWithSignature("wrappedNativeToken()"));
        if (!ok || ret.length < 32 || abi.decode(ret, (address)) != weth) return (false, "wrappedNativeToken() != external.weth");
        (ok, ret) = sp.staticcall(abi.encodeWithSignature("pausedDeposits()"));
        if (!ok || ret.length < 32) return (false, "pausedDeposits() does not answer");
        if (abi.decode(ret, (bool))) console2.log("WARNING Across SpokePool: deposits are paused right now");
        return (true, "");
    }

    /// @notice Pre-deploy validation of the third-party contracts the fee wrappers call. Reverts on the first problem.
    function _validateWrapperExternals() internal {
        (bool ok, string memory why) = _probeSpokePool(_a(_fw("acrossSpokePool")), _a(".external.weth"));
        if (!ok) revert ExternalCheckFailed(string.concat("fees.wrappers.acrossSpokePool: ", why));
        address gw = _a(_fw("l2GatewayRouter"));
        if (gw != address(0)) {
            (ok, why) = _probeGateway(gw, _a(_fw("l1GatewayRouter")), _a(_fw("l1Weth")), _a(".external.weth"));
            if (!ok) revert ExternalCheckFailed(string.concat("fees.wrappers.l2GatewayRouter: ", why));
        } else {
            console2.log("NOTE fee wrappers: l2GatewayRouter is zero, official-bridge ERC-20 withdrawals via Omega disabled (ETH only)");
        }
        (ok, why) = _probeAnnouncer(_a(_fw("erc5564Announcer")));
        if (!ok) revert ExternalCheckFailed(string.concat("fees.wrappers.erc5564Announcer: ", why));
        if (_flag(_fw("requireArbSys"))) {
            if (!_probeArbSys()) revert ExternalCheckFailed("ArbSys(0x64).arbChainID() != chain id (fee wrappers)");
        } else {
            console2.log("WARNING ArbSys probe skipped (fees.wrappers.requireArbSys=false): local fork without ArbOS precompiles only");
        }
        console2.log("external ok: fee-wrapper dependencies (Across SpokePool / gateway router / announcer / ArbSys)");
    }

    /// @notice Deploy the three 4663 fee wrappers. Needs OmegaFeeConfig and the bridge + payments sinks; must run inside
    ///         a broadcast block. No owner, no roles: nothing to hand off.
    function _deployFeeWrappers(Deployment memory dd) internal returns (Deployment memory) {
        if (dd.feeConfig == address(0) || dd.bridgeFeeSink == address(0) || dd.paymentsFeeSink == address(0)) {
            revert Config("fees.wrappers needs OmegaFeeConfig and the bridge / payments OmegaFeeSinks in the same run");
        }
        console2.log("NOTE fee wrappers: no owner, no role, no pause, no sweep.");
        IOmegaFeeConfig fc = IOmegaFeeConfig(dd.feeConfig);
        dd.acrossFeeWrapper =
            address(new OmegaAcrossFeeWrapper(fc, dd.bridgeFeeSink, IAcrossSpokePoolV3(_a(_fw("acrossSpokePool")))));
        dd.canonicalWithdrawFeeWrapper = address(
            new OmegaCanonicalWithdrawFeeWrapper(fc, dd.bridgeFeeSink, IL2GatewayRouterOut(_a(_fw("l2GatewayRouter"))))
        );
        dd.transferFeeRouter =
            address(new OmegaTransferFeeRouter(fc, dd.paymentsFeeSink, IERC5564AnnouncerMin(_a(_fw("erc5564Announcer")))));
        return dd;
    }

    function _checkWrapperCommon(address w, string memory name, address feeConfig, address sink) internal {
        OmegaFeeWrapperBase b = OmegaFeeWrapperBase(payable(w));
        _check(address(b.FEE_CONFIG()) == feeConfig, string.concat(name, ".FEE_CONFIG == OmegaFeeConfig"));
        _check(b.FEE_SINK() == sink, string.concat(name, ".FEE_SINK == the right OmegaFeeSink"));
        _check(b.MAX_FEE_BPS() == 100, string.concat(name, ".MAX_FEE_BPS == 100 (1% ceiling)"));
        _check(!_hasAdminSurface(w), string.concat(name, ": no owner / admin / role / pause function answers"));
        _checkEmpty(w, name);
    }

    /// @notice Every wrapper points at the fee table, the right sink and the configured third-party contract.
    function _checkFeeWrappers(Deployment memory d) internal {
        bool any = d.acrossFeeWrapper != address(0) || d.canonicalWithdrawFeeWrapper != address(0)
            || d.transferFeeRouter != address(0);
        if (!any) {
            if (_wrappersWanted()) _check(false, "fees.wrappers.deploy is true but no fee wrapper is in the deployment file");
            return;
        }
        _checkWrapperCommon(d.acrossFeeWrapper, "OmegaAcrossFeeWrapper", d.feeConfig, d.bridgeFeeSink);
        _checkWrapperCommon(d.canonicalWithdrawFeeWrapper, "OmegaCanonicalWithdrawFeeWrapper", d.feeConfig, d.bridgeFeeSink);
        _checkWrapperCommon(d.transferFeeRouter, "OmegaTransferFeeRouter", d.feeConfig, d.paymentsFeeSink);
        OmegaAcrossFeeWrapper a = OmegaAcrossFeeWrapper(payable(d.acrossFeeWrapper));
        OmegaCanonicalWithdrawFeeWrapper c = OmegaCanonicalWithdrawFeeWrapper(payable(d.canonicalWithdrawFeeWrapper));
        OmegaTransferFeeRouter t = OmegaTransferFeeRouter(payable(d.transferFeeRouter));
        _check(a.FEE_PRODUCT() == keccak256("BRIDGE_ACROSS"), "OmegaAcrossFeeWrapper.FEE_PRODUCT == BRIDGE_ACROSS");
        _check(c.FEE_PRODUCT() == keccak256("BRIDGE_OFFICIAL"), "OmegaCanonicalWithdrawFeeWrapper.FEE_PRODUCT == BRIDGE_OFFICIAL");
        _check(c.ARBSYS() == ARBSYS, "OmegaCanonicalWithdrawFeeWrapper.ARBSYS == 0x64");
        if (vm.keyExistsJson(cfg, ".fees.wrappers")) {
            _check(address(a.SPOKE_POOL()) == _a(_fw("acrossSpokePool")), "OmegaAcrossFeeWrapper.SPOKE_POOL == fees.wrappers.acrossSpokePool");
            _check(a.WRAPPED_NATIVE() == _a(".external.weth"), "OmegaAcrossFeeWrapper.WRAPPED_NATIVE == external.weth");
            _check(
                address(c.GATEWAY_ROUTER()) == _a(_fw("l2GatewayRouter")),
                "OmegaCanonicalWithdrawFeeWrapper.GATEWAY_ROUTER == fees.wrappers.l2GatewayRouter"
            );
            _check(address(t.ANNOUNCER()) == _a(_fw("erc5564Announcer")), "OmegaTransferFeeRouter.ANNOUNCER == fees.wrappers.erc5564Announcer");
        }
        OmegaFeeConfig fc = OmegaFeeConfig(d.feeConfig);
        string[4] memory ps = ["BRIDGE_ACROSS", "BRIDGE_OFFICIAL", "STEALTH_SEND", "PUBLIC_SEND"];
        for (uint256 i = 0; i < 4; ++i) {
            _check(fc.isProduct(keccak256(bytes(ps[i]))), string.concat("OmegaFeeConfig has product ", ps[i]));
        }
    }

    // =============================================================== deployment JSON

    function _readDeployment(string memory path) internal view returns (Deployment memory d) {
        string memory j = vm.readFile(path);
        d.assetRegistry = vm.parseJsonAddress(j, ".assetRegistry");
        d.feeCollector = vm.parseJsonAddress(j, ".feeCollector");
        d.revenueRouter = vm.parseJsonAddress(j, ".revenueRouter");
        d.buybackReserve = vm.parseJsonAddress(j, ".buybackReserve");
        d.rewardDistributor = vm.parseJsonAddress(j, ".rewardDistributor");
        d.teamTreasuryLedger = vm.parseJsonAddress(j, ".teamTreasuryLedger");
        d.burnVerifier = vm.parseJsonAddress(j, ".burnVerifier");
        d.buybackExecutor = vm.parseJsonAddress(j, ".buybackExecutor");
        d.eligibilityAdapter = vm.parseJsonAddress(j, ".eligibilityAdapter");
        d.mldsaVerifier = vm.parseJsonAddress(j, ".mldsaVerifier");
        d.vaultFactory = vm.parseJsonAddress(j, ".vaultFactory");
        d.swapFeeAdapter = vm.parseJsonAddress(j, ".swapFeeAdapter");
        d.poolRegistry = vm.parseJsonAddress(j, ".poolRegistry");
        d.withdrawVerifier = vm.parseJsonAddress(j, ".withdrawVerifier");
        d.poseidon1 = vm.parseJsonAddress(j, ".poseidon1");
        d.poseidon2 = vm.parseJsonAddress(j, ".poseidon2");
        d.poseidon3 = vm.parseJsonAddress(j, ".poseidon3");
        d.privacyPoolRegistry = vm.parseJsonAddress(j, ".privacyPoolRegistry");
        d.privacyPoolFactory = vm.parseJsonAddress(j, ".privacyPoolFactory");
        d.withdrawPQVerifier = vm.parseJsonAddress(j, ".withdrawPQVerifier");
        // Deployment files written before circuit revision 2 (RT2-P-07) lack this key.
        d.ragequitVerifier = _optAddress(j, ".ragequitVerifier");
        d.pqAuthVerifier = vm.parseJsonAddress(j, ".pqAuthVerifier");
        d.quantumPoolFactory = vm.parseJsonAddress(j, ".quantumPoolFactory");
        // Deployment files written before the shielded-action adapters existed lack these keys.
        d.shieldedSwapAdapter = _optAddress(j, ".shieldedSwapAdapter");
        d.shieldedSendAdapter = _optAddress(j, ".shieldedSendAdapter");
        d.shieldedBridgeAdapter = _optAddress(j, ".shieldedBridgeAdapter");
        d.shieldedBatchSwap = _optAddress(j, ".shieldedBatchSwap");
        // Deployment files written before governed fees existed lack these keys.
        d.feeConfig = _optAddress(j, ".feeConfig");
        d.privacyFeeSink = _optAddress(j, ".privacyFeeSink");
        d.bridgeFeeSink = _optAddress(j, ".bridgeFeeSink");
        // Deployment files written before the universal adapter existed lack these keys.
        d.universalSwapAdapter = _optAddress(j, ".universalSwapAdapter");
        d.ponsV2Venue = _optAddress(j, ".ponsV2Venue");
        // Deployment files written before the fee wrappers existed lack these keys.
        d.paymentsFeeSink = _optAddress(j, ".paymentsFeeSink");
        d.acrossFeeWrapper = _optAddress(j, ".acrossFeeWrapper");
        d.canonicalWithdrawFeeWrapper = _optAddress(j, ".canonicalWithdrawFeeWrapper");
        d.transferFeeRouter = _optAddress(j, ".transferFeeRouter");
    }

    function _optAddress(string memory j, string memory key) internal view returns (address) {
        return vm.keyExistsJson(j, key) ? vm.parseJsonAddress(j, key) : address(0);
    }

    function _writeDeployment(Deployment memory d, string memory path) internal {
        string memory o = "omega";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "assetRegistry", d.assetRegistry);
        vm.serializeAddress(o, "feeCollector", d.feeCollector);
        vm.serializeAddress(o, "revenueRouter", d.revenueRouter);
        vm.serializeAddress(o, "buybackReserve", d.buybackReserve);
        vm.serializeAddress(o, "rewardDistributor", d.rewardDistributor);
        vm.serializeAddress(o, "teamTreasuryLedger", d.teamTreasuryLedger);
        vm.serializeAddress(o, "burnVerifier", d.burnVerifier);
        vm.serializeAddress(o, "buybackExecutor", d.buybackExecutor);
        vm.serializeAddress(o, "eligibilityAdapter", d.eligibilityAdapter);
        vm.serializeAddress(o, "mldsaVerifier", d.mldsaVerifier);
        vm.serializeAddress(o, "vaultFactory", d.vaultFactory);
        vm.serializeAddress(o, "swapFeeAdapter", d.swapFeeAdapter);
        vm.serializeAddress(o, "poolRegistry", d.poolRegistry);
        vm.serializeAddress(o, "withdrawVerifier", d.withdrawVerifier);
        vm.serializeAddress(o, "poseidon1", d.poseidon1);
        vm.serializeAddress(o, "poseidon2", d.poseidon2);
        vm.serializeAddress(o, "poseidon3", d.poseidon3);
        vm.serializeAddress(o, "privacyPoolRegistry", d.privacyPoolRegistry);
        vm.serializeAddress(o, "privacyPoolFactory", d.privacyPoolFactory);
        vm.serializeAddress(o, "withdrawPQVerifier", d.withdrawPQVerifier);
        vm.serializeAddress(o, "ragequitVerifier", d.ragequitVerifier);
        vm.serializeAddress(o, "pqAuthVerifier", d.pqAuthVerifier);
        vm.serializeAddress(o, "quantumPoolFactory", d.quantumPoolFactory);
        vm.serializeAddress(o, "shieldedSwapAdapter", d.shieldedSwapAdapter);
        vm.serializeAddress(o, "shieldedSendAdapter", d.shieldedSendAdapter);
        vm.serializeAddress(o, "shieldedBridgeAdapter", d.shieldedBridgeAdapter);
        vm.serializeAddress(o, "shieldedBatchSwap", d.shieldedBatchSwap);
        vm.serializeAddress(o, "feeConfig", d.feeConfig);
        vm.serializeAddress(o, "privacyFeeSink", d.privacyFeeSink);
        vm.serializeAddress(o, "bridgeFeeSink", d.bridgeFeeSink);
        vm.serializeAddress(o, "universalSwapAdapter", d.universalSwapAdapter);
        vm.serializeAddress(o, "paymentsFeeSink", d.paymentsFeeSink);
        vm.serializeAddress(o, "acrossFeeWrapper", d.acrossFeeWrapper);
        vm.serializeAddress(o, "canonicalWithdrawFeeWrapper", d.canonicalWithdrawFeeWrapper);
        vm.serializeAddress(o, "transferFeeRouter", d.transferFeeRouter);
        string memory out = vm.serializeAddress(o, "ponsV2Venue", d.ponsV2Venue);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    // =============================================================== checks

    function _check(bool ok, string memory label) internal {
        if (ok) {
            ++checkPasses;
            console2.log(string.concat("PASS ", label));
        } else {
            ++checkFailures;
            console2.log(string.concat("FAIL ", label));
        }
    }

    function _noRole(address target, bytes32 role, address who, string memory label) internal {
        _check(!Roles(target).hasRole(role, who), label);
    }

    function _hasRole(address target, bytes32 role, address who, string memory label) internal {
        _check(Roles(target).hasRole(role, who), label);
    }

    /// @notice The deployer holds NO role anywhere, and every configured role holder holds its role.
    function _checkRoles(Deployment memory d, address dep) internal {
        bytes32 ADMIN = bytes32(0);
        address admin = _role("admin");
        if (d.assetRegistry != address(0)) {
            AssetRegistry r = AssetRegistry(d.assetRegistry);
            _noRole(d.assetRegistry, ADMIN, dep, "AssetRegistry: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.assetRegistry, r.ASSET_MANAGER_ROLE(), dep, "AssetRegistry: deployer has no ASSET_MANAGER_ROLE");
            _hasRole(d.assetRegistry, ADMIN, admin, "AssetRegistry: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.assetRegistry, r.ASSET_MANAGER_ROLE(), _role("assetManager"), "AssetRegistry: ASSET_MANAGER_ROLE holder");
        }
        if (d.feeCollector != address(0)) {
            FeeCollector c = FeeCollector(payable(d.feeCollector));
            _noRole(d.feeCollector, ADMIN, dep, "FeeCollector: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.feeCollector, c.PRODUCT_MANAGER_ROLE(), dep, "FeeCollector: deployer has no PRODUCT_MANAGER_ROLE");
            _noRole(d.feeCollector, c.PAUSER_ROLE(), dep, "FeeCollector: deployer has no PAUSER_ROLE");
            _hasRole(d.feeCollector, ADMIN, admin, "FeeCollector: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.feeCollector, c.PRODUCT_MANAGER_ROLE(), _role("productManager"), "FeeCollector: PRODUCT_MANAGER_ROLE holder");
            _hasRole(d.feeCollector, c.PAUSER_ROLE(), _role("pauser"), "FeeCollector: PAUSER_ROLE holder");
        }
        if (d.buybackReserve != address(0)) {
            _noRole(d.buybackReserve, ADMIN, dep, "BuybackReserve: deployer has no DEFAULT_ADMIN_ROLE");
            _hasRole(d.buybackReserve, ADMIN, admin, "BuybackReserve: admin multisig holds DEFAULT_ADMIN_ROLE");
        }
        if (d.rewardDistributor != address(0)) {
            RewardDistributor r = RewardDistributor(payable(d.rewardDistributor));
            _noRole(d.rewardDistributor, ADMIN, dep, "RewardDistributor: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.rewardDistributor, r.ROOT_PUBLISHER_ROLE(), dep, "RewardDistributor: deployer has no ROOT_PUBLISHER_ROLE");
            _noRole(d.rewardDistributor, r.ROOT_GUARDIAN_ROLE(), dep, "RewardDistributor: deployer has no ROOT_GUARDIAN_ROLE");
            _noRole(d.rewardDistributor, r.POLICY_ADMIN_ROLE(), dep, "RewardDistributor: deployer has no POLICY_ADMIN_ROLE");
            _hasRole(d.rewardDistributor, ADMIN, admin, "RewardDistributor: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.rewardDistributor, r.ROOT_PUBLISHER_ROLE(), _role("rootPublisher"), "RewardDistributor: ROOT_PUBLISHER_ROLE holder");
            _hasRole(d.rewardDistributor, r.ROOT_GUARDIAN_ROLE(), _role("rootGuardian"), "RewardDistributor: ROOT_GUARDIAN_ROLE holder");
            _hasRole(d.rewardDistributor, r.POLICY_ADMIN_ROLE(), _role("policyAdmin"), "RewardDistributor: POLICY_ADMIN_ROLE holder");
            _check(r.guardianCount() == 1, "RewardDistributor: exactly one root guardian");
        }
        if (d.teamTreasuryLedger != address(0)) {
            TeamTreasuryLedger t = TeamTreasuryLedger(payable(d.teamTreasuryLedger));
            _noRole(d.teamTreasuryLedger, ADMIN, dep, "TeamTreasuryLedger: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.teamTreasuryLedger, t.TEAM_OPERATOR_ROLE(), dep, "TeamTreasuryLedger: deployer has no TEAM_OPERATOR_ROLE");
            _hasRole(d.teamTreasuryLedger, ADMIN, admin, "TeamTreasuryLedger: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.teamTreasuryLedger, t.TEAM_OPERATOR_ROLE(), _role("teamOperator"), "TeamTreasuryLedger: TEAM_OPERATOR_ROLE holder");
            _check(t.destination() != dep && t.pendingDestination() != dep, "TeamTreasuryLedger: deployer is not the team destination");
        }
        if (d.burnVerifier != address(0)) {
            _noRole(d.burnVerifier, ADMIN, dep, "BurnVerifier: deployer has no DEFAULT_ADMIN_ROLE");
            _hasRole(d.burnVerifier, ADMIN, admin, "BurnVerifier: admin multisig holds DEFAULT_ADMIN_ROLE");
        }
        if (d.buybackExecutor != address(0)) {
            BuybackExecutor x = BuybackExecutor(payable(d.buybackExecutor));
            _noRole(d.buybackExecutor, ADMIN, dep, "BuybackExecutor: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.buybackExecutor, x.KEEPER_ROLE(), dep, "BuybackExecutor: deployer has no KEEPER_ROLE");
            _noRole(d.buybackExecutor, x.MARKET_MANAGER_ROLE(), dep, "BuybackExecutor: deployer has no MARKET_MANAGER_ROLE");
            _noRole(d.buybackExecutor, x.BUYBACK_GUARDIAN_ROLE(), dep, "BuybackExecutor: deployer has no BUYBACK_GUARDIAN_ROLE");
            _hasRole(d.buybackExecutor, ADMIN, admin, "BuybackExecutor: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.buybackExecutor, x.MARKET_MANAGER_ROLE(), _role("marketManager"), "BuybackExecutor: MARKET_MANAGER_ROLE holder");
            _hasRole(d.buybackExecutor, x.BUYBACK_GUARDIAN_ROLE(), _role("buybackGuardian"), "BuybackExecutor: BUYBACK_GUARDIAN_ROLE holder");
            _check(x.guardianCount() == 1, "BuybackExecutor: exactly one buyback guardian");
        }
        if (d.swapFeeAdapter != address(0)) {
            OmegaSwapFeeAdapter s = OmegaSwapFeeAdapter(d.swapFeeAdapter);
            _noRole(d.swapFeeAdapter, ADMIN, dep, "OmegaSwapFeeAdapter: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.swapFeeAdapter, s.ROUTER_MANAGER_ROLE(), dep, "OmegaSwapFeeAdapter: deployer has no ROUTER_MANAGER_ROLE");
            _noRole(d.swapFeeAdapter, s.ROUTER_GUARDIAN_ROLE(), dep, "OmegaSwapFeeAdapter: deployer has no ROUTER_GUARDIAN_ROLE");
            _hasRole(d.swapFeeAdapter, ADMIN, admin, "OmegaSwapFeeAdapter: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.swapFeeAdapter, s.ROUTER_MANAGER_ROLE(), _role("routerManager"), "OmegaSwapFeeAdapter: ROUTER_MANAGER_ROLE holder");
            _hasRole(d.swapFeeAdapter, s.ROUTER_GUARDIAN_ROLE(), _role("routerGuardian"), "OmegaSwapFeeAdapter: ROUTER_GUARDIAN_ROLE holder");
        }
        if (d.poolRegistry != address(0)) {
            PoolRegistry p = PoolRegistry(d.poolRegistry);
            _noRole(d.poolRegistry, ADMIN, dep, "PoolRegistry: deployer has no DEFAULT_ADMIN_ROLE");
            _noRole(d.poolRegistry, p.VERIFIER_ROLE(), dep, "PoolRegistry: deployer has no VERIFIER_ROLE");
            _noRole(d.poolRegistry, p.LISTING_GUARDIAN_ROLE(), dep, "PoolRegistry: deployer has no LISTING_GUARDIAN_ROLE");
            _hasRole(d.poolRegistry, ADMIN, admin, "PoolRegistry: admin multisig holds DEFAULT_ADMIN_ROLE");
            _hasRole(d.poolRegistry, p.VERIFIER_ROLE(), _role("poolVerifier"), "PoolRegistry: VERIFIER_ROLE holder");
            _hasRole(d.poolRegistry, p.LISTING_GUARDIAN_ROLE(), _role("listingGuardian"), "PoolRegistry: LISTING_GUARDIAN_ROLE holder");
        }
        if (d.privacyPoolRegistry != address(0)) {
            PrivacyPoolRegistry p = PrivacyPoolRegistry(d.privacyPoolRegistry);
            _check(p.admin() != dep && p.pendingAdmin() != dep && p.guardian() != dep, "PrivacyPoolRegistry: deployer is not admin / pendingAdmin / guardian");
            _check(p.admin() == _role("privacyAdmin"), "PrivacyPoolRegistry: admin == privacyAdmin");
            _check(p.guardian() == _role("privacyGuardian"), "PrivacyPoolRegistry: guardian == privacyGuardian");
            _check(p.pendingAdmin() == address(0), "PrivacyPoolRegistry: no pending admin");
        }
    }

    /// @notice One-shot bindings and immutable wiring between the contracts and the configured externals.
    function _checkWiring(Deployment memory d) internal {
        if (d.feeCollector != address(0)) {
            FeeCollector c = FeeCollector(payable(d.feeCollector));
            RevenueRouter r = RevenueRouter(payable(d.revenueRouter));
            _check(address(c.registry()) == d.assetRegistry, "FeeCollector.registry == AssetRegistry");
            _check(c.router() == d.revenueRouter, "FeeCollector.router bound to RevenueRouter");
            _check(address(r.collector()) == d.feeCollector, "RevenueRouter.collector == FeeCollector");
            _check(address(r.buybackReserve()) == d.buybackReserve, "RevenueRouter.buybackReserve");
            _check(address(r.rewardDistributor()) == d.rewardDistributor, "RevenueRouter.rewardDistributor");
            _check(address(r.teamTreasury()) == d.teamTreasuryLedger, "RevenueRouter.teamTreasury");
            _check(r.SETTLEMENT_DELAY() == _u(".economics.settlementDelay"), "RevenueRouter.SETTLEMENT_DELAY == config");
            _check(BuybackReserve(payable(d.buybackReserve)).router() == d.revenueRouter, "BuybackReserve.router bound");
            _check(RewardDistributor(payable(d.rewardDistributor)).router() == d.revenueRouter, "RewardDistributor.router bound");
            _check(TeamTreasuryLedger(payable(d.teamTreasuryLedger)).router() == d.revenueRouter, "TeamTreasuryLedger.router bound");
            _check(AssetRegistry(d.assetRegistry).CHAIN_ID() == block.chainid, "AssetRegistry.CHAIN_ID == chain");
            _check(!c.paused(), "FeeCollector intake not paused");
            RewardDistributor rd = RewardDistributor(payable(d.rewardDistributor));
            _check(
                rd.EPOCH_ORIGIN() == _u(".economics.epochOrigin") && rd.EPOCH_LENGTH() == _u(".economics.epochLength")
                    && rd.CHALLENGE_WINDOW() == _u(".economics.challengeWindow"),
                "RewardDistributor epoch / challenge parameters == config"
            );
            address[] memory erc20s = vm.parseJsonAddressArray(cfg, ".economics.erc20FeeAssets");
            for (uint256 i = 0; i < erc20s.length; ++i) {
                _check(AssetRegistry(d.assetRegistry).isFeeAsset(erc20s[i]), string.concat("fee asset listed: ", vm.toString(erc20s[i])));
            }
            address reserveExec = BuybackReserve(payable(d.buybackReserve)).executor();
            if (d.buybackExecutor == address(0)) {
                _check(reserveExec == address(0), "BuybackReserve.executor unbound ($LOCK not set, buyback not deployed)");
            } else {
                BuybackExecutor x = BuybackExecutor(payable(d.buybackExecutor));
                _check(BurnVerifier(d.burnVerifier).executor() == d.buybackExecutor, "BurnVerifier.executor bound");
                _check(address(x.burnVerifier()) == d.burnVerifier, "BuybackExecutor.burnVerifier");
                _check(address(x.reserve()) == d.buybackReserve, "BuybackExecutor.reserve");
                _check(x.V3_FACTORY() == _a(".external.uniswapV3Factory"), "BuybackExecutor.V3_FACTORY == config");
                _check(x.WRAPPED_NATIVE() == _a(".external.weth"), "BuybackExecutor.WRAPPED_NATIVE == config weth");
                _check(x.LOCK() == _a(".tokens.lock") && BurnVerifier(d.burnVerifier).LOCK() == _a(".tokens.lock"), "LOCK == config tokens.lock");
                if (reserveExec == address(0)) {
                    console2.log("PENDING BuybackReserve.bindExecutor(executor): admin multisig action (see runbook)");
                } else {
                    _check(reserveExec == d.buybackExecutor, "BuybackReserve.executor == BuybackExecutor");
                }
            }
        }
        if (d.eligibilityAdapter != address(0)) {
            HoodLockEligibilityAdapter e = HoodLockEligibilityAdapter(d.eligibilityAdapter);
            _check(address(e.LOCKER()) == _a(".external.hoodlockLocker"), "EligibilityAdapter.LOCKER == config hoodlockLocker");
            _check(e.OMEGA() == _a(".tokens.omega"), "EligibilityAdapter.OMEGA == config tokens.omega");
        }
        if (d.vaultFactory != address(0)) {
            _check(address(OmegaVaultFactory(d.vaultFactory).verifier()) == d.mldsaVerifier, "OmegaVaultFactory.verifier == MLDSA65Verifier");
            _checkMldsaVector(d.mldsaVerifier);
        }
        if (d.swapFeeAdapter != address(0)) {
            OmegaSwapFeeAdapter s = OmegaSwapFeeAdapter(d.swapFeeAdapter);
            bytes32 pid = keccak256(bytes(vm.parseJsonString(cfg, ".dex.productName")));
            _check(address(s.collector()) == d.feeCollector, "OmegaSwapFeeAdapter.collector == FeeCollector");
            _check(s.PRODUCT_ID() == pid, "OmegaSwapFeeAdapter.PRODUCT_ID == keccak(config productName)");
            _check(s.FEE_BPS() == _u(".dex.feeBps"), "OmegaSwapFeeAdapter.FEE_BPS == config");
            FeeCollector.Product memory p = FeeCollector(payable(d.feeCollector)).getProduct(pid);
            _check(p.adapter == d.swapFeeAdapter && p.active, "FeeCollector product registered to the adapter and active");
            address router = _a(".external.swapRouter02");
            _check(s.routerEnabled(router) || s.routerEta(router) != 0, "SwapRouter02 enabled or proposed (timelock running)");
            PoolRegistry pr = PoolRegistry(d.poolRegistry);
            _check(pr.V3_FACTORY() == _a(".external.uniswapV3Factory"), "PoolRegistry.V3_FACTORY == config");
            _check(address(pr.assetRegistry()) == d.assetRegistry, "PoolRegistry.assetRegistry == AssetRegistry");
            _check(pr.MAX_CREATOR_FEE_BPS() == _u(".dex.maxCreatorFeeBps"), "PoolRegistry.MAX_CREATOR_FEE_BPS == config");
        }
        if (d.privacyPoolRegistry != address(0)) {
            PrivacyPoolRegistry p = PrivacyPoolRegistry(d.privacyPoolRegistry);
            _check(address(p.VERIFIER()) == d.withdrawVerifier, "PrivacyPoolRegistry.VERIFIER == WithdrawVerifier");
            _check(
                d.ragequitVerifier != address(0) && address(p.RAGEQUIT_VERIFIER()) == d.ragequitVerifier,
                "PrivacyPoolRegistry.RAGEQUIT_VERIFIER == RagequitVerifier"
            );
            _check(
                address(p.H1()) == d.poseidon1 && address(p.H2()) == d.poseidon2 && address(p.H3()) == d.poseidon3,
                "PrivacyPoolRegistry Poseidon contracts"
            );
            _check(address(p.FACTORY()) == d.privacyPoolFactory, "PrivacyPoolRegistry.FACTORY");
            _check(address(p.QUANTUM_FACTORY()) == d.quantumPoolFactory, "PrivacyPoolRegistry.QUANTUM_FACTORY");
            _check(
                QuantumPrivacyPoolFactory(d.quantumPoolFactory).REGISTRY() == d.privacyPoolRegistry
                    && PrivacyPoolFactory(d.privacyPoolFactory).REGISTRY() == d.privacyPoolRegistry,
                "both pool factories deploy only for this registry"
            );
            _check(address(p.PQ_WITHDRAW_VERIFIER()) == d.withdrawPQVerifier, "PrivacyPoolRegistry.PQ_WITHDRAW_VERIFIER == WithdrawPQVerifier");
            _check(address(p.PQ_AUTH_VERIFIER()) == d.pqAuthVerifier, "PrivacyPoolRegistry.PQ_AUTH_VERIFIER == ML-DSA verifier");
            if (d.mldsaVerifier != address(0)) {
                _check(d.pqAuthVerifier == d.mldsaVerifier, "QuantumAuth pools use the vault's MLDSA65Verifier");
            }
            _checkMldsaVector(d.pqAuthVerifier);
            _check(address(p.ASSET_REGISTRY()) == d.assetRegistry, "PrivacyPoolRegistry.ASSET_REGISTRY == AssetRegistry");
            _check(IPoseidon2(d.poseidon2).poseidon([uint256(1), uint256(2)]) == POSEIDON2_1_2, "Poseidon2([1,2]) == circomlib reference value");
        }
    }

    /// @dev Real ML-DSA-65 signature from the repo's e2e fixture (TEST KEYS): proves the deployed bytecode verifies.
    function _checkMldsaVector(address verifier) internal {
        string memory fx = vm.readFile(string.concat(vm.projectRoot(), "/test/vault/vectors/e2e-vault-fixture.json"));
        bytes memory pk = vm.parseJsonBytes(fx, ".devicePk");
        bytes32 digest = vm.parseJsonBytes32(fx, ".actions[0].digest");
        bytes memory sig = vm.parseJsonBytes(fx, ".actions[0].sig");
        bool good = MLDSA65Verifier(verifier).verify(pk, abi.encodePacked(digest), sig);
        sig[100] = sig[100] ^ bytes1(0x01);
        bool bad = MLDSA65Verifier(verifier).verify(pk, abi.encodePacked(digest), sig);
        _check(good && !bad, "MLDSA65Verifier accepts a real ML-DSA-65 signature and rejects a 1-bit change");
    }

    function _codeCheck(address a, string memory label) internal {
        if (a != address(0)) _check(a.code.length > 0, string.concat("code at ", label));
    }

    function _checkCode(Deployment memory d) internal {
        _codeCheck(d.assetRegistry, "AssetRegistry");
        _codeCheck(d.feeCollector, "FeeCollector");
        _codeCheck(d.revenueRouter, "RevenueRouter");
        _codeCheck(d.buybackReserve, "BuybackReserve");
        _codeCheck(d.rewardDistributor, "RewardDistributor");
        _codeCheck(d.teamTreasuryLedger, "TeamTreasuryLedger");
        _codeCheck(d.burnVerifier, "BurnVerifier");
        _codeCheck(d.buybackExecutor, "BuybackExecutor");
        _codeCheck(d.eligibilityAdapter, "HoodLockEligibilityAdapter");
        _codeCheck(d.mldsaVerifier, "MLDSA65Verifier");
        _codeCheck(d.vaultFactory, "OmegaVaultFactory");
        _codeCheck(d.swapFeeAdapter, "OmegaSwapFeeAdapter");
        _codeCheck(d.poolRegistry, "PoolRegistry");
        _codeCheck(d.withdrawVerifier, "WithdrawVerifier");
        _codeCheck(d.poseidon1, "Poseidon1");
        _codeCheck(d.poseidon2, "Poseidon2");
        _codeCheck(d.poseidon3, "Poseidon3");
        _codeCheck(d.privacyPoolRegistry, "PrivacyPoolRegistry");
        _codeCheck(d.privacyPoolFactory, "PrivacyPoolFactory");
        _codeCheck(d.withdrawPQVerifier, "WithdrawPQVerifier");
        _codeCheck(d.ragequitVerifier, "RagequitVerifier");
        _codeCheck(d.pqAuthVerifier, "PQ auth verifier (MLDSA65Verifier)");
        _codeCheck(d.quantumPoolFactory, "QuantumPrivacyPoolFactory");
        _codeCheck(d.shieldedSwapAdapter, "ShieldedSwapAdapter");
        _codeCheck(d.shieldedSendAdapter, "ShieldedSendAdapter");
        _codeCheck(d.shieldedBridgeAdapter, "ShieldedBridgeAdapter");
        _codeCheck(d.shieldedBatchSwap, "ShieldedBatchSwap");
        _codeCheck(d.feeConfig, "OmegaFeeConfig");
        _codeCheck(d.privacyFeeSink, "OmegaFeeSink (privacy)");
        _codeCheck(d.bridgeFeeSink, "OmegaFeeSink (bridge)");
        _codeCheck(d.universalSwapAdapter, "OmegaUniversalSwapAdapter");
        _codeCheck(d.ponsV2Venue, "OmegaPonsV2Venue");
        _codeCheck(d.paymentsFeeSink, "OmegaFeeSink (payments)");
        _codeCheck(d.acrossFeeWrapper, "OmegaAcrossFeeWrapper");
        _codeCheck(d.canonicalWithdrawFeeWrapper, "OmegaCanonicalWithdrawFeeWrapper");
        _codeCheck(d.transferFeeRouter, "OmegaTransferFeeRouter");
    }

    function _runAllChecks(Deployment memory d, address dep) internal {
        _checkCode(d);
        _checkRoles(d, dep);
        _checkWiring(d);
        _checkShielded(d);
        _checkFees(d);
        _checkFeeWrappers(d);
        _checkUniversal(d, dep);
        console2.log("checks passed", checkPasses);
        console2.log("checks failed", checkFailures);
        if (checkFailures != 0) revert ChecksFailed(checkFailures);
    }

    // =============================================================== universal swap (dex.universal)

    string internal constant UNI = ".dex.universal.";

    function _uk(string memory k) internal pure returns (string memory) {
        return string.concat(UNI, k);
    }

    /// @notice True when the config asks for the OmegaUniversalSwapAdapter (absent section = false).
    function _universalWanted() internal view returns (bool) {
        return vm.keyExistsJson(cfg, ".dex.universal") && _flag(_uk("deploy"));
    }

    function _universalHooks() internal view returns (address[] memory) {
        return vm.parseJsonAddressArray(cfg, _uk("approvedHooks"));
    }

    /// @notice Read-only checks of everything the universal adapter will route through. Reverts before any
    ///         transaction on the first problem.
    function _validateUniversalExternals() internal view {
        if (_u(_uk("venueDelay")) < 2 days) revert Config("dex.universal.venueDelay below the 2-day minimum");
        address pm = _a(_uk("poolManager"));
        if (pm != address(0)) {
            _requireCode(pm, "dex.universal.poolManager");
            bytes memory code = pm.code;
            bytes4[5] memory sels = [bytes4(0x48c89491), 0xf3cd914c, 0xa5841194, 0x11da60b4, 0x0b0d9c09];
            for (uint256 i = 0; i < sels.length; ++i) {
                if (!_hasPush4(code, sels[i])) revert ExternalCheckFailed("dex.universal.poolManager: unlock/swap/sync/settle/take selector missing");
            }
        }
        address v2 = _a(_uk("v2Factory"));
        if (v2 != address(0)) {
            _requireCode(v2, "dex.universal.v2Factory");
            if (_word(v2, abi.encodeWithSignature("allPairsLength()"), "v2Factory.allPairsLength()") == 0) {
                revert ExternalCheckFailed("dex.universal.v2Factory has no pairs");
            }
        }
        address[] memory hooks = _universalHooks();
        for (uint256 i = 0; i < hooks.length; ++i) {
            _requireCode(hooks[i], "dex.universal.approvedHooks[i]");
            if (pm != address(0)) {
                (bool ok, bytes memory r) = hooks[i].staticcall(abi.encodeWithSignature("poolManager()"));
                if (!ok || r.length < 32 || abi.decode(r, (address)) != pm) {
                    revert ExternalCheckFailed("dex.universal.approvedHooks[i].poolManager() != poolManager");
                }
            }
        }
        address pons = _a(_uk("ponsV2Factory"));
        if (pons != address(0)) {
            _requireCode(pons, "dex.universal.ponsV2Factory");
            _word(pons, abi.encodeWithSignature("launchFee()"), "ponsV2Factory.launchFee()");
            (bool ok, bytes memory r) = pons.staticcall(abi.encodeWithSignature("getLaunchedToken(address)", address(0xdead)));
            if (!ok || r.length < 15 * 32) revert ExternalCheckFailed("ponsV2Factory.getLaunchedToken shape");
        }
        console2.log("external ok: universal swap venues (PoolManager / v2 factory / hooks / Pons v2 factory)");
    }

    function _hasPush4(bytes memory code, bytes4 sel) internal pure returns (bool) {
        for (uint256 i = 0; i + 4 < code.length; ++i) {
            if (code[i] == 0x63 && bytes4(abi.encodePacked(code[i + 1], code[i + 2], code[i + 3], code[i + 4])) == sel) return true;
        }
        return false;
    }

    /// @notice Deploy the universal adapter (+ the Pons v2 curve venue when configured), register its FeeCollector
    ///         product and START every venue timelock (anyone can enable each after dex.universal.venueDelay).
    ///         Needs the FeeCollector (deployer still its admin) and OmegaFeeConfig from the same run. The deployer
    ///         keeps only DEFAULT_ADMIN_ROLE here; the caller hands it to roles.admin.
    function _deployUniversal(Deployment memory dd) internal returns (Deployment memory) {
        if (dd.feeCollector == address(0) || dd.feeConfig == address(0)) {
            revert Config("dex.universal.deploy needs the FeeCollector and OmegaFeeConfig (deploy.economics + fees.deploy) in the same run");
        }
        FeeCollector collector = FeeCollector(payable(dd.feeCollector));
        bytes32 pid = keccak256(bytes(vm.parseJsonString(cfg, _uk("productName"))));
        address[] memory stables = vm.parseJsonAddressArray(cfg, ".fees.stableTokens");
        OmegaUniversalSwapAdapter u = new OmegaUniversalSwapAdapter(
            deployer, collector, IOmegaFeeConfig(dd.feeConfig), pid, _a(".external.weth"), stables, uint64(_u(_uk("venueDelay")))
        );
        dd.universalSwapAdapter = address(u);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), deployer);
        collector.registerProduct(pid, address(u), vm.parseJsonBytes32(cfg, _uk("productMetadataHash")));
        collector.renounceRole(collector.PRODUCT_MANAGER_ROLE());

        u.grantRole(u.VENUE_MANAGER_ROLE(), deployer);
        u.proposeVenue(_a(".external.swapRouter02"), u.KIND_V3());
        address pm = _a(_uk("poolManager"));
        if (pm != address(0)) u.proposeVenue(pm, u.KIND_V4());
        address v2 = _a(_uk("v2Factory"));
        if (v2 != address(0)) u.proposeVenue(v2, u.KIND_V2());
        address[] memory hooks = _universalHooks();
        for (uint256 i = 0; i < hooks.length; ++i) u.proposeVenue(hooks[i], u.KIND_V4_HOOK());
        address pons = _a(_uk("ponsV2Factory"));
        if (pons != address(0)) {
            OmegaPonsV2Venue v = new OmegaPonsV2Venue(address(u), pons, _a(".external.weth"));
            dd.ponsV2Venue = address(v);
            u.proposeVenue(address(v), u.KIND_VENUE());
        }
        u.renounceRole(u.VENUE_MANAGER_ROLE());
        u.grantRole(u.VENUE_MANAGER_ROLE(), _role("routerManager"));
        u.grantRole(u.VENUE_GUARDIAN_ROLE(), _role("routerGuardian"));
        return dd;
    }

    function _venueOk(OmegaUniversalSwapAdapter u, address v, uint8 kind) internal view returns (bool) {
        return u.venueKindPlusOne(v) == kind + 1 && (u.venueEnabled(v) || u.venueEta(v) != 0);
    }

    function _checkUniversal(Deployment memory d, address dep) internal {
        if (d.universalSwapAdapter == address(0)) {
            console2.log("NOTE OmegaUniversalSwapAdapter not deployed (dex.universal.deploy false)");
            return;
        }
        OmegaUniversalSwapAdapter u = OmegaUniversalSwapAdapter(payable(d.universalSwapAdapter));
        bytes32 ADMIN = bytes32(0);
        _noRole(d.universalSwapAdapter, ADMIN, dep, "UniversalSwapAdapter: deployer has no DEFAULT_ADMIN_ROLE");
        _noRole(d.universalSwapAdapter, u.VENUE_MANAGER_ROLE(), dep, "UniversalSwapAdapter: deployer has no VENUE_MANAGER_ROLE");
        _noRole(d.universalSwapAdapter, u.VENUE_GUARDIAN_ROLE(), dep, "UniversalSwapAdapter: deployer has no VENUE_GUARDIAN_ROLE");
        _hasRole(d.universalSwapAdapter, ADMIN, _role("admin"), "UniversalSwapAdapter: admin multisig holds DEFAULT_ADMIN_ROLE");
        _hasRole(d.universalSwapAdapter, u.VENUE_MANAGER_ROLE(), _role("routerManager"), "UniversalSwapAdapter: VENUE_MANAGER_ROLE holder");
        _hasRole(d.universalSwapAdapter, u.VENUE_GUARDIAN_ROLE(), _role("routerGuardian"), "UniversalSwapAdapter: VENUE_GUARDIAN_ROLE holder");

        _checkUniversalConfig(d, u);
        _checkUniversalVenues(d, u);
    }

    function _checkUniversalConfig(Deployment memory d, OmegaUniversalSwapAdapter u) internal {
        bytes32 pid = keccak256(bytes(vm.parseJsonString(cfg, _uk("productName"))));
        _check(address(u.collector()) == d.feeCollector, "UniversalSwapAdapter.collector == FeeCollector");
        _check(address(u.feeConfig()) == d.feeConfig, "UniversalSwapAdapter.feeConfig == OmegaFeeConfig");
        _check(u.PRODUCT_ID() == pid, "UniversalSwapAdapter.PRODUCT_ID == keccak(dex.universal.productName)");
        _check(u.WETH() == _a(".external.weth"), "UniversalSwapAdapter.WETH == config weth");
        _check(u.VENUE_DELAY() == _u(_uk("venueDelay")), "UniversalSwapAdapter.VENUE_DELAY == config");
        FeeCollector.Product memory p = FeeCollector(payable(d.feeCollector)).getProduct(pid);
        _check(p.adapter == d.universalSwapAdapter && p.active, "FeeCollector universal product registered to the adapter and active");
        address[] memory stables = vm.parseJsonAddressArray(cfg, ".fees.stableTokens");
        address[] memory have = u.stableAssets();
        bool same = have.length == stables.length;
        for (uint256 i = 0; same && i < stables.length; ++i) same = u.isStableAsset(stables[i]);
        _check(same, "UniversalSwapAdapter stable set == fees.stableTokens");
        uint16 std = IOmegaFeeConfig(d.feeConfig).feeBps(keccak256("SWAP_STANDARD"));
        uint16 stb = IOmegaFeeConfig(d.feeConfig).feeBps(keccak256("SWAP_STABLE"));
        _check(std <= 100 && stb <= 100, "SWAP_STANDARD / SWAP_STABLE within the 1% adapter ceiling");

    }

    function _checkUniversalVenues(Deployment memory d, OmegaUniversalSwapAdapter u) internal {
        _check(_venueOk(u, _a(".external.swapRouter02"), u.KIND_V3()), "SwapRouter02 proposed/enabled as KIND_V3");
        address pm = _a(_uk("poolManager"));
        if (pm != address(0)) _check(_venueOk(u, pm, u.KIND_V4()), "v4 PoolManager proposed/enabled as KIND_V4");
        address v2 = _a(_uk("v2Factory"));
        if (v2 != address(0)) _check(_venueOk(u, v2, u.KIND_V2()), "Uniswap v2 factory proposed/enabled as KIND_V2");
        address[] memory hooks = _universalHooks();
        for (uint256 i = 0; i < hooks.length; ++i) _check(_venueOk(u, hooks[i], u.KIND_V4_HOOK()), "approved v4 hook proposed/enabled as KIND_V4_HOOK");
        if (d.ponsV2Venue != address(0)) {
            OmegaPonsV2Venue v = OmegaPonsV2Venue(payable(d.ponsV2Venue));
            _check(v.adapter() == d.universalSwapAdapter, "OmegaPonsV2Venue.adapter == UniversalSwapAdapter");
            _check(v.factory() == _a(_uk("ponsV2Factory")), "OmegaPonsV2Venue.factory == config ponsV2Factory");
            _check(v.WETH() == _a(".external.weth"), "OmegaPonsV2Venue.WETH == config weth");
            _check(_venueOk(u, d.ponsV2Venue, u.KIND_VENUE()), "OmegaPonsV2Venue proposed/enabled as KIND_VENUE");
            _check(!_hasAdminSurface(d.ponsV2Venue), "OmegaPonsV2Venue: no owner / admin / role / pause function answers");
        }
    }
}
