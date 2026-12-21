// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {OmegaAcrossFeeForwarder, IFeeCollectorRelease} from "../../src/fees/OmegaAcrossFeeForwarder.sol";
import {IAcrossSpokePoolV3} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {MockSpokePool} from "../fees/FeeWrapperMocks.sol";

/// Base fee core → OmegaAcrossFeeForwarder → Across deposit to the pinned Robinhood Chain fee sink.
contract OmegaAcrossFeeForwarderTest is Test {
    bytes32 internal constant PRODUCT = keccak256("omega.product.swap.base.v1");
    address internal constant RH_SINK = address(0xb5f35AA91708c4F545b3510ADAeb8b334f443A69);
    address internal constant RH_WETH = address(0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73);
    address internal constant RH_USDG = address(0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168);
    uint256 internal constant WINDOW = 1 hours;

    address internal admin = makeAddr("baseAdmin");
    AssetRegistry internal registry;
    FeeCollector internal collector;
    OmegaFeeSink internal sink;
    MockERC20 internal usdc;
    MockERC20 internal weth;
    MockSpokePool internal spoke;
    OmegaAcrossFeeForwarder internal fwd;

    function setUp() public {
        vm.chainId(8453);
        vm.warp(1_800_000_000);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        spoke = new MockSpokePool(address(weth));
        registry = new AssetRegistry(admin);
        collector = new FeeCollector(admin, registry);
        sink = new OmegaFeeSink(collector, PRODUCT);
        vm.startPrank(admin);
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), admin);
        registry.listAsset(Economics.NATIVE, AssetRegistry.TokenClass.Native, 1);
        registry.listAsset(address(usdc), AssetRegistry.TokenClass.StandardERC20, 1);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), admin);
        collector.registerProduct(PRODUCT, address(sink), keccak256("base swap fees"));
        vm.stopPrank();
        address[] memory ins = new address[](2);
        address[] memory outs = new address[](2);
        (ins[0], outs[0]) = (Economics.NATIVE, RH_WETH);
        (ins[1], outs[1]) = (address(usdc), RH_USDG);
        fwd = new OmegaAcrossFeeForwarder(IFeeCollectorRelease(address(collector)), IAcrossSpokePoolV3(address(spoke)), 4663, RH_SINK, WINDOW, ins, outs);
        vm.prank(admin);
        collector.bindRouter(address(fwd));
    }

    function _collectEth(uint256 amount) internal returns (bytes32 key) {
        vm.deal(address(sink), amount);
        key = sink.flush(Economics.NATIVE);
    }

    function _q(uint256 out) internal view returns (OmegaAcrossFeeForwarder.Quote memory) {
        return OmegaAcrossFeeForwarder.Quote(out, address(0), uint32(block.timestamp), uint32(block.timestamp + 2 hours), 0);
    }

    function test_settlesAndBridgesEthToTheRobinhoodSink() public {
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = _collectEth(1 ether);
        vm.warp(block.timestamp + WINDOW + 1);
        fwd.settleAndBridge(Economics.NATIVE, keys, block.timestamp - WINDOW, 1, _q(0.999 ether));
        MockSpokePool.Dep memory d = spoke.lastDep();
        assertEq(d.recipient, RH_SINK);
        assertEq(d.destinationChainId, 4663);
        assertEq(d.inputToken, address(weth));
        assertEq(d.outputToken, RH_WETH);
        assertEq(d.inputAmount, 1 ether);
        assertEq(d.value, 1 ether);
        assertEq(d.depositor, address(fwd)); // refunds come back here
        assertEq(address(fwd).balance, 0);
    }

    function test_bridgesUsdcAsUsdg() public {
        usdc.mint(address(sink), 50e6);
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = sink.flush(address(usdc));
        vm.warp(block.timestamp + WINDOW + 1);
        fwd.settleAndBridge(address(usdc), keys, block.timestamp - WINDOW, 2, _q(49.9e6));
        MockSpokePool.Dep memory d = spoke.lastDep();
        assertEq(d.outputToken, RH_USDG);
        assertEq(usdc.balanceOf(address(spoke)), 50e6);
        assertEq(usdc.allowance(address(fwd), address(spoke)), 0);
    }

    function test_refusesBeforeTheRefundWindow() public {
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = _collectEth(1 ether);
        vm.expectRevert();
        fwd.settleAndBridge(Economics.NATIVE, keys, block.timestamp, 1, _q(0.999 ether));
    }

    function test_capsWhatTheBridgeMayKeep() public {
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = _collectEth(1 ether);
        vm.warp(block.timestamp + WINDOW + 1);
        uint256 na = block.timestamp - WINDOW;
        vm.expectRevert(abi.encodeWithSelector(OmegaAcrossFeeForwarder.OutputTooLow.selector, 1 ether, 0.99 ether));
        fwd.settleAndBridge(Economics.NATIVE, keys, na, 1, _q(0.99 ether)); // 1% > 0.5% ceiling
        vm.expectRevert(abi.encodeWithSelector(OmegaAcrossFeeForwarder.OutputTooHigh.selector, 1 ether, 1.1 ether));
        fwd.settleAndBridge(Economics.NATIVE, keys, na, 1, _q(1.1 ether));
    }

    function test_refusesBadDeadlinesAndStaleQuotes() public {
        vm.deal(address(fwd), 1 ether);
        OmegaAcrossFeeForwarder.Quote memory q = _q(0.999 ether);
        q.fillDeadline = uint32(block.timestamp + 7 hours);
        vm.expectRevert(OmegaAcrossFeeForwarder.BadDeadline.selector);
        fwd.bridgeBalance(Economics.NATIVE, q);
        q = _q(0.999 ether);
        q.quoteTimestamp = uint32(block.timestamp - 31 minutes);
        vm.expectRevert(OmegaAcrossFeeForwarder.StaleQuote.selector);
        fwd.bridgeBalance(Economics.NATIVE, q);
    }

    function test_unroutedAssetAndEmptyBalanceRefused() public {
        weth.mint(address(fwd), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(OmegaAcrossFeeForwarder.AssetNotRouted.selector, address(weth)));
        fwd.bridgeBalance(address(weth), _q(0.999 ether));
        vm.expectRevert(OmegaAcrossFeeForwarder.NothingToBridge.selector);
        fwd.bridgeBalance(Economics.NATIVE, _q(0));
    }

    function test_refundedBalanceCanBeBridgedAgainByAnyone() public {
        vm.deal(address(fwd), 0.3 ether); // e.g. an Across refund of an expired deposit
        vm.prank(makeAddr("anyone"));
        fwd.bridgeBalance(Economics.NATIVE, _q(0.2995 ether));
        assertEq(spoke.lastDep().recipient, RH_SINK);
        assertEq(address(fwd).balance, 0);
    }

    function test_onlyTheForwarderCanRelease() public {
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = _collectEth(1 ether);
        vm.warp(block.timestamp + WINDOW + 1);
        vm.expectRevert();
        collector.releaseForSettlement(Economics.NATIVE, keys, block.timestamp - WINDOW, 1);
    }

    function test_constructorRefusesBadConfig() public {
        address[] memory ins = new address[](1);
        address[] memory outs = new address[](1);
        (ins[0], outs[0]) = (Economics.NATIVE, RH_WETH);
        vm.expectRevert(OmegaAcrossFeeForwarder.InvalidConfig.selector);
        new OmegaAcrossFeeForwarder(IFeeCollectorRelease(address(collector)), IAcrossSpokePoolV3(address(spoke)), 8453, RH_SINK, WINDOW, ins, outs); // same chain
        vm.expectRevert(OmegaAcrossFeeForwarder.ZeroAddress.selector);
        new OmegaAcrossFeeForwarder(IFeeCollectorRelease(address(collector)), IAcrossSpokePoolV3(address(spoke)), 4663, address(0), WINDOW, ins, outs);
    }
}
