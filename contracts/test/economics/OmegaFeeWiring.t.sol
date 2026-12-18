// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ShieldedActionsFixture} from "../privacy/actions/ShieldedActionsFixture.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {ShieldedActionBase} from "../../src/privacy/actions/ShieldedActionBase.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter, IERC5564Announcer} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter, IL2GatewayRouterMinimal} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {IShieldedPoolRegistry} from "../../src/privacy/interfaces/IShieldedAction.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// No `feeBps` function: every call to it reverts (a broken / wrong config address).
contract BrokenFeeConfig {
    uint256 public x;
}

/// Governed fees end to end: OmegaFeeConfig → pools / shielded adapters → OmegaFeeSink → FeeCollector.
/// Starting values are the founder-approved ones (docs/economics/fees.md).
contract OmegaFeeWiringTest is ShieldedActionsFixture {
    bytes32 internal constant PRIV_PRODUCT = keccak256("omega.product.privacy.fees.v1");

    OmegaFeeConfig internal cfg;
    OmegaFeeSink internal fsink;
    address internal feeOwner = makeAddr("omegaMultisig");
    address internal feeGuardian = makeAddr("feeGuardian");

    ShieldedSwapAdapter internal swapG;
    ShieldedSendAdapter internal sendG;
    ShieldedBridgeAdapter internal bridgeG;
    OmegaPrivacyPool internal gEth; // governed native pool
    OmegaPrivacyPool internal gEth2;
    OmegaPrivacyPool internal gUsdc;

    function setUp() public override {
        super.setUp();
        fsink = new OmegaFeeSink(collector, PRIV_PRODUCT);
        vm.prank(admin);
        collector.registerProduct(PRIV_PRODUCT, address(fsink), keccak256("privacy fees methodology (test)"));

        bytes32[] memory p = new bytes32[](6);
        uint16[] memory b = new uint16[](6);
        (p[0], b[0]) = (keccak256("SWAP_STANDARD"), 30);
        (p[1], b[1]) = (keccak256("SWAP_STABLE"), 10);
        (p[2], b[2]) = (keccak256("SWAP_SHIELDED"), 50);
        (p[3], b[3]) = (keccak256("POOL_DEPOSIT"), 25);
        (p[4], b[4]) = (keccak256("RELAY_MARGIN"), 10);
        (p[5], b[5]) = (keccak256("BRIDGE_FAST"), 10);
        cfg = new OmegaFeeConfig(feeOwner, feeGuardian, address(fsink), p, b, new address[](0));

        IShieldedPoolRegistry r = IShieldedPoolRegistry(address(preg));
        swapG = new ShieldedSwapAdapter(r, adapter, address(weth9), cfg, address(fsink));
        sendG = new ShieldedSendAdapter(r, IERC5564Announcer(address(0)), cfg, address(fsink));
        bridgeG = new ShieldedBridgeAdapter(r, IL2GatewayRouterMinimal(address(gw)), cfg, address(fsink));

        gEth = _gpool(address(0), 0.01 ether);
        gEth2 = _gpool(address(0), 0.01 ether);
        gUsdc = _gpool(address(usdc), 1e6);
        _fund(gEth, 10 ether);
        _fund(gUsdc, 10_000e6);
    }

    function _gpool(address asset, uint256 minDeposit) internal returns (OmegaPrivacyPool q) {
        q = new OmegaPrivacyPool(asset, 0, IFeeSink(address(fsink)), postman, minDeposit, h1, h2, h3, acceptAll, rqPreimage, address(cfg));
        preg.set(address(q), true);
        vm.prank(postman);
        q.setAspRoot(1, bytes32("asp"));
    }

    // ================================================================== pool deposit fee (live, governed)

    function test_pool_depositFeeIsLiveFromConfig() public {
        assertEq(gEth.depositFeeBps(), 25);
        uint256 before = gEth.accruedFees();
        _fund(gEth, 1 ether);
        assertEq(gEth.accruedFees() - before, 0.0025 ether);

        vm.prank(feeOwner);
        cfg.setFee(keccak256("POOL_DEPOSIT"), 10); // decrease: immediate
        assertEq(gEth.depositFeeBps(), 10);
        before = gEth.accruedFees();
        _fund(gEth, 1 ether);
        assertEq(gEth.accruedFees() - before, 0.001 ether);

        vm.prank(feeOwner);
        cfg.setFee(keccak256("POOL_DEPOSIT"), 40); // increase: queued
        assertEq(gEth.depositFeeBps(), 10, "increase applied before the timelock");
        vm.warp(block.timestamp + 48 hours);
        cfg.applyFee(keccak256("POOL_DEPOSIT"));
        assertEq(gEth.depositFeeBps(), 40);
    }

    function test_pool_feesFlowToFeeCollector() public {
        _fund(gEth, 4 ether);
        uint256 accrued = gEth.accruedFees();
        assertGt(accrued, 0);
        gEth.flushFees();
        assertEq(address(fsink).balance, accrued);
        bytes32 key = fsink.flush(address(0));
        FeeCollector.Receipt memory rc = collector.getReceipt(key);
        assertEq(rc.amount, accrued);
        assertEq(rc.asset, Economics.NATIVE);
        assertEq(rc.productId, PRIV_PRODUCT);
        assertEq(address(fsink).balance, 0);
    }

    function test_pool_brokenConfigMeansZeroFee_neverBlocksDeposits() public {
        BrokenFeeConfig broken = new BrokenFeeConfig();
        OmegaPrivacyPool q = new OmegaPrivacyPool(
            address(0), 0, IFeeSink(address(fsink)), postman, 0.01 ether, h1, h2, h3, acceptAll, rqPreimage, address(broken)
        );
        assertEq(q.depositFeeBps(), 0);
        _fund(q, 1 ether);
        assertEq(q.accruedFees(), 0);
        assertEq(q.totalNoteValue(), 1 ether);
    }

    function test_pool_zeroAllStopsDepositFees() public {
        vm.prank(feeGuardian);
        cfg.zeroAll();
        uint256 before = gEth.accruedFees();
        _fund(gEth, 1 ether);
        assertEq(gEth.accruedFees(), before);
    }

    function test_pool_governedConstructorChecks() public {
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector); // fee must come from the config only
        new OmegaPrivacyPool(address(0), 25, IFeeSink(address(fsink)), postman, 1, h1, h2, h3, acceptAll, rqPreimage, address(cfg));
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector); // sink must have code
        new OmegaPrivacyPool(address(0), 0, IFeeSink(makeAddr("eoaSink")), postman, 1, h1, h2, h3, acceptAll, rqPreimage, address(cfg));
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector); // config must have code
        new OmegaPrivacyPool(address(0), 0, IFeeSink(address(fsink)), postman, 1, h1, h2, h3, acceptAll, rqPreimage, makeAddr("eoaCfg"));
    }

    function testFuzz_pool_feeNeverAboveOnePercent(uint96 value, uint8 bps) public {
        uint16 b = uint16(bound(bps, 0, 100));
        vm.prank(feeOwner);
        cfg.setFee(keccak256("POOL_DEPOSIT"), b);
        vm.warp(block.timestamp + 48 hours);
        (, uint64 eta) = cfg.pendingFee(keccak256("POOL_DEPOSIT"));
        if (eta != 0) cfg.applyFee(keccak256("POOL_DEPOSIT"));
        uint256 v = bound(value, 0.01 ether, 100 ether);
        uint256 before = gEth.accruedFees();
        _fund(gEth, v);
        assertLe((gEth.accruedFees() - before) * 10_000, v * 100);
    }

    // ================================================================== private send (RELAY_MARGIN)

    function test_send_note_takesRelayMarginToSink() public {
        uint256 pre = _pre("bob");
        uint256 n0 = gEth2.totalNoteValue();
        _spend(gEth, _w(address(sendG), 0, sendG.encodeNote(address(gEth2), pre, EXIT_C, 10)), 1 ether);
        assertEq(address(fsink).balance, 0.001 ether, "0.10 % relay margin");
        // the target pool then charges its own deposit fee (0.25 %) on the rest
        uint256 net = 0.999 ether;
        assertEq(gEth2.totalNoteValue() - n0, net - net * 25 / 10_000);
        assertEq(address(sendG).balance, 0);
    }

    function test_send_stealth_netAmountAndFee() public {
        address s = makeAddr("stealthG");
        bytes memory epk = abi.encodePacked(bytes1(0x02), bytes32(uint256(5)));
        _spend(gUsdc, _w(address(sendG), 0, sendG.encodeStealth(s, epk, 3, 10)), 1_000e6);
        assertEq(usdc.balanceOf(s), 999e6);
        assertEq(usdc.balanceOf(address(fsink)), 1e6);
    }

    function test_send_rateAboveSignedMaxReverts_noteUnspent() public {
        bytes memory data = sendG.encodeNote(address(gEth2), _pre("x"), EXIT_C, 9);
        _spendExpect(gEth, _w(address(sendG), 0, data), 1 ether,
            abi.encodeWithSelector(ShieldedActionBase.FeeAboveSigned.selector, uint256(10), uint16(9)));
    }

    function test_send_decreasePassesThroughImmediately() public {
        vm.prank(feeOwner);
        cfg.setFee(keccak256("RELAY_MARGIN"), 5);
        _spend(gEth, _w(address(sendG), 0, sendG.encodeNote(address(gEth2), _pre("y"), EXIT_C, 10)), 1 ether);
        assertEq(address(fsink).balance, 0.0005 ether, "charged the current (lower) rate, not the signed max");
    }

    function test_send_queuedIncreaseCannotBindSignedAction() public {
        vm.prank(feeOwner);
        cfg.setFee(keccak256("RELAY_MARGIN"), 50);
        vm.warp(block.timestamp + 48 hours);
        cfg.applyFee(keccak256("RELAY_MARGIN"));
        // An action proved with the old max (10) cannot be charged the new rate: it reverts, note unspent.
        bytes memory data = sendG.encodeNote(address(gEth2), _pre("z"), EXIT_C, 10);
        _spendExpect(gEth, _w(address(sendG), 0, data), 1 ether,
            abi.encodeWithSelector(ShieldedActionBase.FeeAboveSigned.selector, uint256(50), uint16(10)));
    }

    // ================================================================== private bridge-out (RELAY_MARGIN)

    function test_bridge_eth_takesRelayMargin() public {
        address l1 = makeAddr("l1G");
        uint256 before = arb.count();
        _spend(gEth, _w(address(bridgeG), 0, bridgeG.encode(l1, address(0), 10)), 2 ether);
        (address dest, uint256 v) = arb.calls(before);
        assertEq(dest, l1);
        assertEq(v, 2 ether - 0.002 ether);
        assertEq(address(fsink).balance, 0.002 ether);
        (uint256 fee, uint16 bps) = bridgeG.quoteFee(2 ether);
        assertEq(fee, 0.002 ether);
        assertEq(bps, 10);
    }

    // ================================================================== shielded swap (SWAP_SHIELDED)

    function test_swap_effectiveFeeIsShieldedRate() public {
        (uint16 sur, uint16 ad, uint16 eff) = swapG.feeSplitBps();
        assertEq(sur, 20);
        assertEq(ad, 30);
        assertEq(eff, 50);
        OmegaPrivacyPool out = _gpool(address(usdc), 1e6);
        uint256 amount = 1 ether;
        uint256 surcharge = amount * 20 / 10_000;
        uint256 collectorBefore = weth9.balanceOf(address(collector));
        _spend(gEth, _w(address(swapG), 0, _gSwapData(address(out), _pre("sw"), 50)), amount);
        // surcharge in the input asset (native ETH) to the sink; the adapter's 0.30 % (in WETH) to the FeeCollector
        assertEq(address(fsink).balance, surcharge);
        assertEq(weth9.balanceOf(address(collector)) - collectorBefore, (amount - surcharge) * 30 / 10_000);
        assertEq(address(swapG).balance, 0);
        assertEq(weth9.balanceOf(address(swapG)), 0);
    }

    function test_swap_signedMaxBelowEffectiveReverts() public {
        OmegaPrivacyPool out = _gpool(address(usdc), 1e6);
        _spendExpect(gEth, _w(address(swapG), 0, _gSwapData(address(out), _pre("sw2"), 49)), 1 ether,
            abi.encodeWithSelector(ShieldedActionBase.FeeAboveSigned.selector, uint256(50), uint16(49)));
    }

    function test_swap_zeroAll_leavesOnlyImmutableAdapterFee() public {
        vm.prank(feeGuardian);
        cfg.zeroAll();
        (uint16 sur,, uint16 eff) = swapG.feeSplitBps();
        assertEq(sur, 0);
        assertEq(eff, 30, "legacy OmegaSwapFeeAdapter FEE_BPS is immutable");
        OmegaPrivacyPool out = _gpool(address(usdc), 1e6);
        _spend(gEth, _w(address(swapG), 0, _gSwapData(address(out), _pre("sw3"), 30)), 1 ether);
        assertEq(address(fsink).balance, 0);
    }

    function _gSwapData(address outPool, uint256 pre, uint16 maxFee) internal view returns (bytes memory) {
        return abi.encode(
            ShieldedSwapAdapter.SwapAction({
                router: address(v3router),
                poolFee: POOL_FEE,
                minAmountOut: 1,
                deadline: uint64(block.timestamp + 10 minutes),
                outputPool: outPool,
                outputPrecommitment: pre,
                exitCommitment: EXIT_C,
                maxFeeBps: maxFee
            })
        );
    }

    // ================================================================== adapters: construction

    function test_adapter_constructorChecks() public {
        IShieldedPoolRegistry r = IShieldedPoolRegistry(address(preg));
        vm.expectRevert(ShieldedActionBase.InvalidConfig.selector); // sink without config
        new ShieldedSendAdapter(r, IERC5564Announcer(address(0)), IOmegaFeeConfig(address(0)), address(fsink));
        vm.expectRevert(ShieldedActionBase.InvalidConfig.selector); // config without sink
        new ShieldedSendAdapter(r, IERC5564Announcer(address(0)), cfg, address(0));
        vm.expectRevert(ShieldedActionBase.InvalidConfig.selector); // EOA sink
        new ShieldedSendAdapter(r, IERC5564Announcer(address(0)), cfg, makeAddr("eoaSink"));
    }

    // ================================================================== OmegaFeeSink

    function test_sink_erc20FlushCreatesReceipt() public {
        usdc.mint(address(fsink), 123e6);
        bytes32 key = fsink.flush(address(usdc));
        FeeCollector.Receipt memory rc = collector.getReceipt(key);
        assertEq(rc.amount, 123e6);
        assertEq(rc.asset, address(usdc));
        assertEq(usdc.balanceOf(address(fsink)), 0);
        assertEq(usdc.allowance(address(fsink), address(collector)), 0);
        assertEq(fsink.flushCount(), 1);
    }

    function test_sink_nothingToFlush() public {
        vm.expectRevert(OmegaFeeSink.NothingToFlush.selector);
        fsink.flush(address(usdc));
    }

    function test_sink_unlistedAssetStays() public {
        MockERC20 junk = new MockERC20("Junk (test)", "JUNK", 18);
        junk.mint(address(fsink), 5);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.UnsupportedAsset.selector, address(junk)));
        fsink.flush(address(junk));
        assertEq(junk.balanceOf(address(fsink)), 5);
    }

    function test_sink_receivePoolFeesNativeMismatch() public {
        vm.expectRevert(OmegaFeeSink.NativeMismatch.selector);
        fsink.receivePoolFees{value: 1}(address(0), 2);
        vm.deal(address(this), 1);
        vm.expectRevert(OmegaFeeSink.NativeMismatch.selector);
        fsink.receivePoolFees{value: 1}(address(usdc), 0);
    }

    function test_sink_pausedCollectorKeepsFeesInSink() public {
        vm.deal(address(fsink), 1 ether);
        vm.prank(pauser);
        collector.pause();
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        fsink.flush(address(0));
        assertEq(address(fsink).balance, 1 ether);
    }
}
