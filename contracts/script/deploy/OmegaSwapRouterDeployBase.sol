// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaSwapRouter} from "../../src/dex/OmegaSwapRouter.sol";
import {OmegaPonsV2Venue} from "../../src/dex/venues/OmegaPonsV2Venue.sol";

/// @title OmegaSwapRouterDeployBase — config, pre-deploy validation and post-deploy checks of the swap router ADD-ON.
///        One OmegaSwapRouter next to the EXISTING core deployment, in SINK mode: the fee rate is the deployed
///        OmegaFeeConfig's SWAP_STANDARD / SWAP_STABLE, fees go to the deployed payments OmegaFeeSink (→ FeeCollector →
///        40 / 50 / 10). No core contract is touched. The initial venues are enabled by the constructor; their runtime
///        code is pinned by codehash in the config.
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/swaprouter.config.json). Core addresses: $OMEGA_CORE_DEPLOYMENT or
///         `.coreDeployment`.
abstract contract OmegaSwapRouterDeployBase is OmegaDeployBase {
    bytes32 internal constant STD = keccak256("SWAP_STANDARD");
    bytes32 internal constant STABLE = keccak256("SWAP_STABLE");

    struct SCore {
        address feeConfig;
        address feeSink;
        address feeCollector;
        address weth;
        address ponsV2Factory;
        address admin;
        uint64 venueDelay;
        address[] stables;
        address[] venues;
        uint8[] kinds;
    }

    string internal coreJson;
    string internal corePrefix;

    function _loadCore() internal returns (SCore memory c) {
        string memory p = vm.envOr("OMEGA_CORE_DEPLOYMENT", vm.parseJsonString(cfg, ".coreDeployment"));
        coreJson = vm.readFile(p);
        corePrefix = vm.keyExistsJson(coreJson, ".contracts") ? ".contracts." : ".";
        c.feeConfig = _core("feeConfig");
        c.feeCollector = _core("feeCollector");
        string memory dest = vm.parseJsonString(cfg, ".swapRouter.feeDestination");
        if (keccak256(bytes(dest)) != keccak256("paymentsFeeSink")) revert Config("swapRouter.feeDestination must be paymentsFeeSink");
        c.feeSink = _core("paymentsFeeSink");
        c.weth = _a(".swapRouter.weth");
        c.ponsV2Factory = _a(".swapRouter.ponsV2Factory");
        c.admin = _role("admin");
        c.venueDelay = uint64(vm.parseJsonUint(cfg, ".swapRouter.venueDelay"));
        c.stables = vm.parseJsonAddressArray(cfg, ".swapRouter.stableAssets");
        uint256 n;
        while (vm.keyExistsJson(cfg, string.concat(".swapRouter.venues[", vm.toString(n), "]"))) ++n;
        c.venues = new address[](n);
        c.kinds = new uint8[](n);
        for (uint256 i = 0; i < n; ++i) {
            string memory k = string.concat(".swapRouter.venues[", vm.toString(i), "]");
            c.venues[i] = vm.parseJsonAddress(cfg, string.concat(k, ".address"));
            c.kinds[i] = uint8(vm.parseJsonUint(cfg, string.concat(k, ".kind")));
        }
        console2.log("core deployment", p);
    }

    function _core(string memory k) internal view returns (address) {
        string memory key = string.concat(corePrefix, k);
        if (!vm.keyExistsJson(coreJson, key)) revert Config(string.concat("core deployment has no ", k));
        return vm.parseJsonAddress(coreJson, key);
    }

    /// @notice Read-only checks before any transaction: core fee table (both swap products), payments sink (bound to
    ///         the core FeeCollector, the active adapter of its product), WETH / stables are fee assets, and every
    ///         venue's runtime code equals its pinned codehash.
    function _validateSwapRouter(SCore memory c) internal {
        _requireCode(c.feeConfig, "core fee table");
        _requireCode(c.feeSink, "core payments fee sink");
        _requireCode(c.feeCollector, "core FeeCollector");
        OmegaFeeConfig fc = OmegaFeeConfig(c.feeConfig);
        if (!fc.isProduct(STD) || !fc.isProduct(STABLE)) revert ExternalCheckFailed("SWAP_STANDARD / SWAP_STABLE not in the core fee table");
        if (fc.feeBps(STD) > 100 || fc.feeBps(STABLE) > 100) revert ExternalCheckFailed("swap fee above 1%");
        OmegaFeeSink s = OmegaFeeSink(payable(c.feeSink));
        if (address(s.COLLECTOR()) != c.feeCollector) revert ExternalCheckFailed("payments fee sink: COLLECTOR != core FeeCollector");
        FeeCollector.Product memory p = FeeCollector(payable(c.feeCollector)).getProduct(s.PRODUCT_ID());
        if (p.adapter != c.feeSink || !p.active) revert ExternalCheckFailed("payments fee sink: not the active FeeCollector product adapter");
        AssetRegistry reg = FeeCollector(payable(c.feeCollector)).registry();
        if (!reg.isFeeAsset(c.weth)) revert ExternalCheckFailed("WETH is not a fee asset");
        for (uint256 i = 0; i < c.stables.length; ++i) {
            if (!reg.isFeeAsset(c.stables[i])) revert ExternalCheckFailed("stable asset is not a fee asset");
        }
        for (uint256 i = 0; i < c.venues.length; ++i) {
            string memory k = string.concat(".swapRouter.venues[", vm.toString(i), "]");
            if (c.venues[i].codehash != vm.parseJsonBytes32(cfg, string.concat(k, ".codehash"))) {
                revert ExternalCheckFailed(string.concat("venue code differs from its pinned codehash: ", vm.parseJsonString(cfg, string.concat(k, ".name"))));
            }
        }
        // No Pons on this chain (e.g. Base): the router is built without a Pons venue.
        if (c.ponsV2Factory != address(0) && c.ponsV2Factory.codehash != vm.parseJsonBytes32(cfg, ".swapRouter.ponsV2FactoryCodehash")) {
            revert ExternalCheckFailed("Pons v2 factory code differs from its pinned codehash");
        }
        console2.log("external ok: fee table / payments sink / fee assets / venue code");
    }

    function _deployRouter(SCore memory c) internal returns (address) {
        return address(
            new OmegaSwapRouter(
                c.admin,
                FeeCollector(payable(c.feeCollector)),
                IOmegaFeeConfig(c.feeConfig),
                bytes32(0),
                c.feeSink,
                c.weth,
                c.stables,
                c.venueDelay,
                c.venues,
                c.kinds,
                c.ponsV2Factory
            )
        );
    }

    function _checkSwapRouter(SCore memory c, address a) internal {
        if (a == address(0) || a.code.length == 0) {
            _check(false, "OmegaSwapRouter deployed");
            return;
        }
        OmegaSwapRouter r = OmegaSwapRouter(payable(a));
        _check(address(r.collector()) == c.feeCollector, "OmegaSwapRouter.collector == core FeeCollector");
        _check(address(r.feeConfig()) == c.feeConfig, "OmegaSwapRouter.feeConfig == core OmegaFeeConfig");
        _check(r.FEE_SINK() == c.feeSink, "OmegaSwapRouter.FEE_SINK == core payments OmegaFeeSink");
        _check(r.PRODUCT_ID() == bytes32(0), "OmegaSwapRouter in SINK mode (PRODUCT_ID == 0)");
        _check(r.FEE_PRODUCT() == OmegaFeeSink(payable(c.feeSink)).PRODUCT_ID(), "OmegaSwapRouter.FEE_PRODUCT == payments product");
        _check(r.WETH() == c.weth, "OmegaSwapRouter.WETH");
        _check(r.VENUE_DELAY() == c.venueDelay && c.venueDelay >= 2 days, "OmegaSwapRouter.VENUE_DELAY >= 2 days");
        _check(r.MAX_FEE_BPS_CEILING() == 100, "OmegaSwapRouter 1% ceiling");
        for (uint256 i = 0; i < c.stables.length; ++i) {
            _check(r.isStableAsset(c.stables[i]), "stable asset set");
        }
        for (uint256 i = 0; i < c.venues.length; ++i) {
            _check(r.isVenue(c.venues[i], c.kinds[i]), string.concat("venue enabled at deployment: ", vm.toString(c.venues[i])));
        }
        address pv = r.PONS_V2_VENUE();
        if (c.ponsV2Factory == address(0)) _check(pv == address(0), "no Pons on this chain: no OmegaPonsV2Venue");
        else _check(pv != address(0) && r.isVenue(pv, 2), "OmegaPonsV2Venue created and enabled");
        if (pv != address(0)) {
            _check(OmegaPonsV2Venue(payable(pv)).adapter() == a, "OmegaPonsV2Venue.adapter == the router");
            _check(OmegaPonsV2Venue(payable(pv)).factory() == c.ponsV2Factory, "OmegaPonsV2Venue.factory == Pons v2 factory");
        }
        _check(r.hasRole(r.DEFAULT_ADMIN_ROLE(), c.admin), "roles.admin holds DEFAULT_ADMIN_ROLE");
        _check(!r.hasRole(r.DEFAULT_ADMIN_ROLE(), deployer), "deployer holds no role");
        _check(!r.hasRole(r.VENUE_MANAGER_ROLE(), deployer) && !r.hasRole(r.VENUE_MANAGER_ROLE(), c.admin), "no venue manager yet (later venues need a grant, then 2 days)");
        _check(r.currentFeeBps(c.weth, c.stables[0]) == OmegaFeeConfig(c.feeConfig).feeBps(STD), "router reads the live SWAP_STANDARD rate");
        if (a.balance == 0) _check(true, "OmegaSwapRouter holds no ETH");
        else console2.log("NOTE OmegaSwapRouter holds ETH it did not take in (a donation to a precomputed address; harmless)");
    }

    function _writeSwapRouter(SCore memory c, address a, string memory path) internal {
        string memory o = "swaprouter";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "swapRouterFeeSink", c.feeSink);
        vm.serializeAddress(o, "swapRouterPonsV2Venue", OmegaSwapRouter(payable(a)).PONS_V2_VENUE());
        string memory out = vm.serializeAddress(o, "swapRouter", a);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readRouter(string memory path) internal view returns (address) {
        return vm.parseJsonAddress(vm.readFile(path), ".swapRouter");
    }
}
