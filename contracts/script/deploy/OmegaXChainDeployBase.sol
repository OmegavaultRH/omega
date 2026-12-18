// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaXChainEndpoint} from "../../src/xchain/OmegaXChainEndpoint.sol";
import {OmegaXChainEndpointL1} from "../../src/xchain/OmegaXChainEndpointL1.sol";
import {OmegaXChainEndpointL2} from "../../src/xchain/OmegaXChainEndpointL2.sol";
import {IArbInboxMessenger} from "../../src/xchain/interfaces/IArbitrumMessaging.sol";

/// @title OmegaXChainDeployBase — config, pre-deploy validation and post-deploy checks of the cross-chain ADD-ON
///        (docs/xchain.md, docs/adr/ADR-004-cross-chain.md). It deploys ONE OmegaXChainEndpoint next to an EXISTING core
///        deployment and changes no core contract: the fee rate is read from the deployed OmegaFeeConfig (product
///        BRIDGE_XCHAIN, added by the fee owner through setFee + applyFee), released fees go to the deployed, ownerless
///        bridge OmegaFeeSink (→ FeeCollector → 40 / 50 / 10) or, on Ethereum, to the deployed OmegaL1FeeForwarder.
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/xchain.config.json for 4663, deploy/xchain.ethereum.config.json for
///         Ethereum). Core addresses: the file named by $OMEGA_CORE_DEPLOYMENT or `.coreDeployment` — either the flat
///         file the core scripts write or the deployments file of /admin/deploy (`{ contracts: { … } }`).
abstract contract OmegaXChainDeployBase is OmegaDeployBase {
    bytes32 internal constant XCHAIN_PRODUCT = keccak256("BRIDGE_XCHAIN");

    struct XCore {
        address feeConfig;
        address feeSink;
        address feeCollector; // 4663 only
        bool child;
    }

    string internal coreJson;
    string internal corePrefix;

    function _loadCore() internal returns (XCore memory c) {
        string memory p = vm.envOr("OMEGA_CORE_DEPLOYMENT", vm.parseJsonString(cfg, ".coreDeployment"));
        coreJson = vm.readFile(p);
        corePrefix = vm.keyExistsJson(coreJson, ".contracts") ? ".contracts." : ".";
        c.child = keccak256(bytes(vm.parseJsonString(cfg, ".endpoint.side"))) == keccak256("child");
        if (c.child) {
            c.feeConfig = _core("feeConfig");
            c.feeSink = _core("bridgeFeeSink");
            c.feeCollector = _core("feeCollector");
        } else {
            c.feeConfig = _core("l1FeeConfig");
            c.feeSink = _core("l1FeeForwarder");
        }
        console2.log("core deployment", p);
    }

    function _core(string memory k) internal view returns (address) {
        string memory key = string.concat(corePrefix, k);
        if (!vm.keyExistsJson(coreJson, key)) revert Config(string.concat("core deployment has no ", k));
        return vm.parseJsonAddress(coreJson, key);
    }

    function _side() internal view returns (bool child) {
        bytes32 s = keccak256(bytes(vm.parseJsonString(cfg, ".endpoint.side")));
        if (s != keccak256("child") && s != keccak256("parent")) revert Config("endpoint.side must be child or parent");
        return s == keccak256("child");
    }

    function _endpointConfig(XCore memory c) internal view returns (OmegaXChainEndpoint.EndpointConfig memory e) {
        e.owner = _role("xchainOwner");
        e.guardian = _role("xchainGuardian");
        e.feeConfig = IOmegaFeeConfig(c.feeConfig);
        e.feeSink = c.feeSink;
        e.peerChainId = _u(".endpoint.peerChainId");
        e.initialPeer = _a(".endpoint.initialPeer");
        e.refundGrace = uint64(_u(".endpoint.refundGrace"));
        e.configDelay = uint64(_u(".endpoint.configDelay"));
    }

    function _assetLimits() internal view returns (OmegaXChainEndpoint.AssetLimit[] memory l) {
        address[] memory assets = vm.parseJsonAddressArray(cfg, ".endpoint.limits.assets");
        uint256[] memory pi = vm.parseJsonUintArray(cfg, ".endpoint.limits.perIntent");
        uint256[] memory pw = vm.parseJsonUintArray(cfg, ".endpoint.limits.perWindow");
        if (assets.length != pi.length || assets.length != pw.length) revert Config("endpoint.limits arrays differ in length");
        l = new OmegaXChainEndpoint.AssetLimit[](assets.length);
        for (uint256 i = 0; i < assets.length; ++i) {
            if (pi[i] > type(uint128).max || pw[i] > type(uint128).max || pi[i] > pw[i]) revert Config("endpoint.limits: bad value");
            l[i] = OmegaXChainEndpoint.AssetLimit(assets[i], uint128(pi[i]), uint128(pw[i]));
        }
    }

    /// @notice Read-only checks of the existing core contracts and the rollup contracts, before any transaction.
    function _validateXChain(XCore memory c) internal {
        _requireCode(c.feeConfig, "core fee table");
        _requireCode(c.feeSink, "core fee sink");
        if (_word(c.feeConfig, abi.encodeWithSignature("MAX_FEE_BPS()"), "fee table MAX_FEE_BPS") != 100) {
            revert ExternalCheckFailed("core fee table: MAX_FEE_BPS != 100");
        }
        if (c.child) {
            OmegaFeeSink s = OmegaFeeSink(payable(c.feeSink));
            if (address(s.COLLECTOR()) != c.feeCollector) revert ExternalCheckFailed("bridge fee sink: COLLECTOR != core FeeCollector");
            FeeCollector.Product memory p = FeeCollector(payable(c.feeCollector)).getProduct(s.PRODUCT_ID());
            if (p.adapter != c.feeSink || !p.active) revert ExternalCheckFailed("bridge fee sink: not the active FeeCollector product adapter");
            if (_flag(".endpoint.requireArbSys")) {
                if (!_probeArbSys()) revert ExternalCheckFailed("ArbSys(0x64).arbChainID() != chain id");
            } else {
                console2.log("WARNING ArbSys probe skipped (endpoint.requireArbSys=false): local fork without ArbOS precompiles only");
            }
        } else {
            address inbox = _a(".endpoint.inbox");
            _requireCode(inbox, "endpoint.inbox");
            if (IArbInboxMessenger(inbox).bridge() != _a(".endpoint.bridge")) revert ExternalCheckFailed("Inbox.bridge() != endpoint.bridge");
        }
        uint256 peerChain = _u(".endpoint.peerChainId");
        if (peerChain == 0 || peerChain == block.chainid) revert Config("endpoint.peerChainId");
        _assetLimits();
        console2.log("external ok: core fee table / fee sink / rollup messaging");
    }

    function _deployEndpoint(XCore memory c) internal returns (address) {
        if (c.child) return address(new OmegaXChainEndpointL2(_endpointConfig(c), _assetLimits()));
        return address(new OmegaXChainEndpointL1(_endpointConfig(c), _assetLimits(), IArbInboxMessenger(_a(".endpoint.inbox"))));
    }

    /// @notice Founder follow-ups that the deployer cannot do, printed as multisig actions (plan.mjs lists them).
    function _logFollowUps(XCore memory c, address endpoint) internal view {
        OmegaFeeConfig fc = OmegaFeeConfig(c.feeConfig);
        uint256 bps = _u(".fee.startingBps");
        if (bps > 100) revert Config("fee.startingBps above the 1% hard ceiling");
        (, uint64 eta) = fc.pendingFee(XCHAIN_PRODUCT);
        if (!fc.isProduct(XCHAIN_PRODUCT) && eta == 0 && bps > 0) {
            console2.log("FEE OWNER MULTISIG ACTION (add the BRIDGE_XCHAIN fee; queued behind the fee timelock, then anyone calls applyFee): to", c.feeConfig);
            console2.log(vm.toString(abi.encodeCall(OmegaFeeConfig.setFee, (XCHAIN_PRODUCT, uint16(bps)))));
        }
        if (OmegaXChainEndpoint(payable(endpoint)).peer() == address(0)) {
            console2.log("NOTE peer not set: intake stays closed until the xchainOwner calls proposePeer(<other side's endpoint>) and anyone calls activatePeer() after CONFIG_DELAY");
        } else if (_needsIntakePause(c, endpoint)) {
            console2.log("XCHAIN GUARDIAN MULTISIG ACTION (pause intake here until the Robinhood Chain endpoint's peer is active; the xchainOwner unpauses then): to", endpoint);
            console2.log(vm.toString(abi.encodeCall(OmegaXChainEndpoint.pause, ())));
        }
    }

    /// @notice RT3-X-03: an Ethereum-side endpoint deployed with its peer set and assets enabled accepts intents at
    ///         once, but the Robinhood Chain endpoint can neither fill nor cancel them until ITS peer is active
    ///         (proposePeer + CONFIG_DELAY); such intents only come back through the proof-free refund (10 days). The
    ///         guardian pauses intake until then (printed as a multisig action).
    function _needsIntakePause(XCore memory c, address endpoint) internal view returns (bool) {
        if (c.child || OmegaXChainEndpoint(payable(endpoint)).peer() == address(0)) return false;
        OmegaXChainEndpoint.AssetLimit[] memory l = _assetLimits();
        for (uint256 i = 0; i < l.length; ++i) if (l[i].perIntent != 0) return true;
        return false;
    }

    // =============================================================== checks

    function _checkXChain(XCore memory c, address endpoint) internal {
        if (endpoint == address(0) || endpoint.code.length == 0) {
            _check(false, "OmegaXChainEndpoint deployed");
            return;
        }
        OmegaXChainEndpoint e = OmegaXChainEndpoint(payable(endpoint));
        _check(e.owner() == _role("xchainOwner"), "OmegaXChainEndpoint.owner == roles.xchainOwner");
        _check(e.guardian() == _role("xchainGuardian"), "OmegaXChainEndpoint.guardian == roles.xchainGuardian");
        _check(e.owner() != deployer && e.pendingOwner() != deployer && e.guardian() != deployer, "OmegaXChainEndpoint: deployer holds no role");
        _check(e.pendingOwner() == address(0), "OmegaXChainEndpoint: no pending owner");
        _check(address(e.FEE_CONFIG()) == c.feeConfig, "OmegaXChainEndpoint.FEE_CONFIG == core OmegaFeeConfig");
        _check(e.FEE_SINK() == c.feeSink, c.child ? "OmegaXChainEndpoint.FEE_SINK == core bridge OmegaFeeSink" : "OmegaXChainEndpoint.FEE_SINK == OmegaL1FeeForwarder");
        _check(e.FEE_PRODUCT() == XCHAIN_PRODUCT, "OmegaXChainEndpoint.FEE_PRODUCT == BRIDGE_XCHAIN");
        _check(e.MAX_FEE_BPS() == 100, "OmegaXChainEndpoint.MAX_FEE_BPS == 100 (1% ceiling)");
        _check(e.PEER_CHAIN_ID() == _u(".endpoint.peerChainId"), "OmegaXChainEndpoint.PEER_CHAIN_ID == endpoint.peerChainId");
        _check(e.peer() == _a(".endpoint.initialPeer"), "OmegaXChainEndpoint.peer == endpoint.initialPeer");
        _check(e.REFUND_GRACE() == _u(".endpoint.refundGrace") && e.REFUND_GRACE() >= 8 days, "OmegaXChainEndpoint.REFUND_GRACE == config (>= 8 days)");
        _check(e.CONFIG_DELAY() == _u(".endpoint.configDelay") && e.CONFIG_DELAY() >= 1 days, "OmegaXChainEndpoint.CONFIG_DELAY == config (>= 1 day)");
        _check(!e.paused(), "OmegaXChainEndpoint: intake not paused");
        _check(e.intakeNonce() == 0 && e.outboundNonce() == 0, "OmegaXChainEndpoint: fresh (no intents, no messages)");
        OmegaXChainEndpoint.AssetLimit[] memory l = _assetLimits();
        for (uint256 i = 0; i < l.length; ++i) {
            (uint128 pi, uint128 pw) = e.limits(l[i].asset);
            _check(pi == l[i].perIntent && pw == l[i].perWindow, string.concat("limits == config: ", vm.toString(l[i].asset)));
            _check(e.totalEscrowed(l[i].asset) == 0, string.concat("nothing escrowed: ", vm.toString(l[i].asset)));
        }
        if (c.child) {
            _check(OmegaXChainEndpointL2(payable(endpoint)).ARBSYS() == ARBSYS, "OmegaXChainEndpointL2.ARBSYS == 0x64");
        } else {
            _check(address(OmegaXChainEndpointL1(payable(endpoint)).INBOX()) == _a(".endpoint.inbox"), "OmegaXChainEndpointL1.INBOX == endpoint.inbox");
        }
        // RT3-D-01 (= RT2-D-01 for the add-on): the endpoint's CREATE address is public (deployer + nonce), so anyone can
        // send it 1 wei before it exists. A stray balance must not fail the run: the endpoint credits it to nobody
        // (escrows, fees and credits are tracked in storage; the invariant is balance >= obligations, not equality).
        if (endpoint.balance == 0) _check(true, "OmegaXChainEndpoint holds no ETH");
        else console2.log("NOTE OmegaXChainEndpoint holds ETH it did not take in (a donation to a precomputed address; harmless, credited to nobody)");
        OmegaFeeConfig fc = OmegaFeeConfig(c.feeConfig);
        _check(fc.feeBps(XCHAIN_PRODUCT) <= 100, "BRIDGE_XCHAIN fee <= 1%");
        if (!fc.isProduct(XCHAIN_PRODUCT)) console2.log("NOTE BRIDGE_XCHAIN is not in the fee table yet: transfers carry no Omega fee until the fee owner adds it");
    }

    function _writeXChain(XCore memory c, address endpoint, string memory path) internal {
        string memory o = "xchain";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, c.child ? "xchainFeeConfig" : "l1XChainFeeConfig", c.feeConfig);
        vm.serializeAddress(o, c.child ? "xchainFeeSink" : "l1XChainFeeSink", c.feeSink);
        string memory out = vm.serializeAddress(o, c.child ? "xchainEndpoint" : "l1XChainEndpoint", endpoint);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readEndpoint(string memory path, bool child) internal view returns (address) {
        string memory j = vm.readFile(path);
        return vm.parseJsonAddress(j, child ? ".xchainEndpoint" : ".l1XChainEndpoint");
    }
}
