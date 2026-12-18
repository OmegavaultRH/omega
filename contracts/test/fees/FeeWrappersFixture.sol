// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";
import {
    IAcrossSpokePoolV3,
    IL2GatewayRouterOut,
    IArbInboxRetryable,
    IL1GatewayRouterOut,
    IERC5564AnnouncerMin
} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {MockAnnouncer} from "../privacy/actions/ShieldedMocks.sol";
import {
    MockWrappedNative,
    MockSpokePool,
    MockArbSysW,
    MockL2RouterW,
    BurnableMock,
    MockInbox,
    MockL1RouterW
} from "./FeeWrapperMocks.sol";

/// Shared setup: real FeeCollector / AssetRegistry / OmegaFeeConfig / OmegaFeeSinks, mocked third parties.
abstract contract FeeWrappersFixture is EconomicsFixture {
    bytes32 internal constant BRIDGE_PID = keccak256("omega.product.bridge.fast.v1");
    bytes32 internal constant PAY_PID = keccak256("omega.product.payments.fees.v1");

    bytes32 internal constant P_OFFICIAL = keccak256("BRIDGE_OFFICIAL");
    bytes32 internal constant P_ACROSS = keccak256("BRIDGE_ACROSS");
    bytes32 internal constant P_STEALTH = keccak256("STEALTH_SEND");
    bytes32 internal constant P_PUBLIC = keccak256("PUBLIC_SEND");

    address internal feeOwner = makeAddr("feeMultisig");
    address internal feeGuardian = makeAddr("feeGuardian");
    address internal user = makeAddr("user");
    address internal dest = makeAddr("destination");

    OmegaFeeConfig internal cfg;
    OmegaFeeSink internal bridgeSink;
    OmegaFeeSink internal paySink;

    MockWrappedNative internal wn;
    MockSpokePool internal spoke;
    MockArbSysW internal arb;
    MockL2RouterW internal l2r;
    BurnableMock internal l2tok;
    address internal l1tok = makeAddr("l1Token");
    MockInbox internal inbox;
    MockL1RouterW internal l1r;
    MockAnnouncer internal ann;

    OmegaAcrossFeeWrapper internal across;
    OmegaCanonicalWithdrawFeeWrapper internal cw;
    OmegaL1BridgeFeeWrapper internal l1w;
    OmegaL1FeeForwarder internal fwd;
    OmegaTransferFeeRouter internal tr;

    /// The 13 products with their starting values (deploy/mainnet.config.template.json fees.starting).
    function _products() internal pure returns (bytes32[] memory p, uint16[] memory b) {
        string[13] memory n = [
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
        uint16[13] memory v = [uint16(30), 10, 50, 25, 10, 10, 10, 10, 10, 0, 10, 0, 10];
        p = new bytes32[](13);
        b = new uint16[](13);
        for (uint256 i = 0; i < 13; ++i) {
            p[i] = keccak256(bytes(n[i]));
            b[i] = v[i];
        }
    }

    function setUp() public virtual override {
        super.setUp();
        bridgeSink = new OmegaFeeSink(collector, BRIDGE_PID);
        paySink = new OmegaFeeSink(collector, PAY_PID);
        vm.startPrank(admin);
        collector.registerProduct(BRIDGE_PID, address(bridgeSink), keccak256("bridge fees (test)"));
        collector.registerProduct(PAY_PID, address(paySink), keccak256("payments fees (test)"));
        vm.stopPrank();
        (bytes32[] memory p, uint16[] memory b) = _products();
        cfg = new OmegaFeeConfig(feeOwner, feeGuardian, address(bridgeSink), p, b, new address[](0));

        wn = new MockWrappedNative();
        spoke = new MockSpokePool(address(wn));
        vm.etch(address(0x64), address(new MockArbSysW()).code);
        arb = MockArbSysW(address(0x64));
        l2r = new MockL2RouterW();
        l2tok = new BurnableMock();
        l2r.setRoute(l1tok, address(l2tok));
        inbox = new MockInbox();
        l1r = new MockL1RouterW();
        ann = new MockAnnouncer();

        IOmegaFeeConfig c = IOmegaFeeConfig(address(cfg));
        across = new OmegaAcrossFeeWrapper(c, address(bridgeSink), IAcrossSpokePoolV3(address(spoke)));
        cw = new OmegaCanonicalWithdrawFeeWrapper(c, address(bridgeSink), IL2GatewayRouterOut(address(l2r)));
        fwd = new OmegaL1FeeForwarder(
            IArbInboxRetryable(address(inbox)), IL1GatewayRouterOut(address(l1r)), address(l1r.standard()), address(wn), makeAddr("l2FeeSink")
        );
        l1w = new OmegaL1BridgeFeeWrapper(
            c, address(fwd), IArbInboxRetryable(address(inbox)), IL1GatewayRouterOut(address(l1r)), address(l1r.standard())
        );
        tr = new OmegaTransferFeeRouter(c, address(paySink), IERC5564AnnouncerMin(address(ann)));

        vm.deal(user, 1_000 ether);
        usdc.mint(user, 1e30);
        l2tok.mint(user, 1e30);
        vm.startPrank(user);
        usdc.approve(address(across), type(uint256).max);
        usdc.approve(address(tr), type(uint256).max);
        usdc.approve(address(l1w), type(uint256).max);
        l2tok.approve(address(cw), type(uint256).max);
        vm.stopPrank();
    }

    function _dl() internal view returns (uint64) {
        return uint64(block.timestamp + 20 minutes);
    }

    /// Raise a fee through the real timelock (queue as owner, wait, apply).
    function _raise(bytes32 product, uint16 bps) internal {
        vm.prank(feeOwner);
        cfg.setFee(product, bps);
        vm.warp(block.timestamp + cfg.timelock());
        cfg.applyFee(product);
    }
}
