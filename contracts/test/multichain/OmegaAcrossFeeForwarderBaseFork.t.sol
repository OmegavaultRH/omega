// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";
import {RemoteChainFork} from "./RemoteChainFork.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {OmegaAcrossFeeForwarder, IFeeCollectorRelease} from "../../src/fees/OmegaAcrossFeeForwarder.sol";
import {IAcrossSpokePoolV3} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/// The remote-chain fee core and forwarder against the real Across SpokePool and USDC on a fork (Base by default; Arbitrum
/// One, OP Mainnet, Ethereum with OMEGA_REMOTE_CHAIN; addresses from deploy/<chain>.config.json, RemoteChainFork).
/// Every SpokePool checked on chain 2026-12-21: chainId() = the chain, wrappedNativeToken() = config weth,
/// pausedDeposits() = false, fillDeadlineBuffer() = 21600, depositQuoteTimeBuffer() = 3600.
/// Opt-in:  OMEGA_FORK=1 [OMEGA_REMOTE_CHAIN=optimism] [OMEGA_FORK_RPC=...] forge test --match-contract OmegaAcrossFeeForwarderBaseFork -vv
contract OmegaAcrossFeeForwarderBaseForkTest is RemoteChainFork {
    address internal SPOKE;
    address internal WETH;
    address internal USDC;
    bytes32 internal constant PRODUCT = keccak256("omega.product.swap.base.v1");
    bytes32 internal constant FUNDS_DEPOSITED = keccak256(
        "FundsDeposited(bytes32,bytes32,uint256,uint256,uint256,uint256,uint32,uint32,uint32,bytes32,bytes32,bytes32,bytes)"
    );

    bool internal on;
    address internal admin = makeAddr("baseAdmin");
    FeeCollector internal collector;
    OmegaFeeSink internal sink;
    OmegaAcrossFeeForwarder internal fwd;

    function setUp() public {
        on = vm.envOr("OMEGA_FORK", false);
        if (!on) return;
        RemoteChain memory c = _forkRemote();
        (SPOKE, WETH, USDC) = (c.spokePool, c.weth, c.usdc);
        AssetRegistry registry = new AssetRegistry(admin);
        collector = new FeeCollector(admin, registry);
        sink = new OmegaFeeSink(collector, PRODUCT);
        vm.startPrank(admin);
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), admin);
        registry.listAsset(Economics.NATIVE, AssetRegistry.TokenClass.Native, 1);
        registry.listAsset(USDC, AssetRegistry.TokenClass.StandardERC20, 1);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), admin);
        collector.registerProduct(PRODUCT, address(sink), keccak256("base swap fees"));
        vm.stopPrank();
        address[] memory ins = new address[](2);
        address[] memory outs = new address[](2);
        (ins[0], outs[0]) = (Economics.NATIVE, RH_WETH);
        (ins[1], outs[1]) = (USDC, RH_USDG);
        fwd = new OmegaAcrossFeeForwarder(
            IFeeCollectorRelease(address(collector)), IAcrossSpokePoolV3(SPOKE), 4663, RH_SINK, 1 hours, ins, outs
        );
        vm.prank(admin);
        collector.bindRouter(address(fwd));
    }

    function _q(uint256 out) internal view returns (OmegaAcrossFeeForwarder.Quote memory) {
        return OmegaAcrossFeeForwarder.Quote(out, address(0), uint32(block.timestamp), uint32(block.timestamp + 2 hours), 0);
    }

    function _settle(address asset, bytes32 key, uint256 out) internal {
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = key;
        vm.warp(block.timestamp + 1 hours + 1);
        vm.recordLogs();
        fwd.settleAndBridge(asset, keys, block.timestamp - 1 hours, 1, _q(out));
    }

    function _deposit() internal returns (bytes32 inputToken, bytes32 outputToken, uint256 inAmt, uint256 outAmt, uint256 dst, bytes32 depositor, bytes32 recipient) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == SPOKE && logs[i].topics[0] == FUNDS_DEPOSITED) {
                dst = uint256(logs[i].topics[1]);
                depositor = logs[i].topics[3];
                (inputToken, outputToken, inAmt, outAmt,,,, recipient,,) =
                    abi.decode(logs[i].data, (bytes32, bytes32, uint256, uint256, uint32, uint32, uint32, bytes32, bytes32, bytes));
                return (inputToken, outputToken, inAmt, outAmt, dst, depositor, recipient);
            }
        }
        revert("no FundsDeposited");
    }

    function test_ethFeesReachAnAcrossDepositToTheRobinhoodSink() public {
        if (!on) return;
        // Dust some addresses already hold on the forked chain (Ethereum: 1 wei at a test-deployer CREATE address) stays.
        (uint256 fwd0, uint256 col0) = (address(fwd).balance, address(collector).balance);
        vm.deal(address(sink), 0.4 ether);
        bytes32 key = sink.flush(Economics.NATIVE);
        uint256 spokeWeth = IERC20(WETH).balanceOf(SPOKE);
        _settle(Economics.NATIVE, key, 0.3996 ether);
        (bytes32 it, bytes32 ot, uint256 ia, uint256 oa, uint256 dst, bytes32 dep, bytes32 rcp) = _deposit();
        assertEq(address(uint160(uint256(it))), WETH);
        assertEq(address(uint160(uint256(ot))), RH_WETH);
        assertEq(ia, 0.4 ether);
        assertEq(oa, 0.3996 ether);
        assertEq(dst, 4663);
        assertEq(address(uint160(uint256(dep))), address(fwd));
        assertEq(address(uint160(uint256(rcp))), RH_SINK);
        assertEq(IERC20(WETH).balanceOf(SPOKE), spokeWeth + 0.4 ether);
        assertEq(address(fwd).balance, fwd0);
        assertEq(address(collector).balance, col0);
    }

    function test_usdcFeesArriveAsUsdg() public {
        if (!on) return;
        deal(USDC, address(sink), 25e6);
        bytes32 key = sink.flush(USDC);
        _settle(USDC, key, 24.98e6);
        (, bytes32 ot, uint256 ia,, uint256 dst,, bytes32 rcp) = _deposit();
        assertEq(address(uint160(uint256(ot))), RH_USDG);
        assertEq(ia, 25e6);
        assertEq(dst, 4663);
        assertEq(address(uint160(uint256(rcp))), RH_SINK);
        assertEq(IERC20(USDC).balanceOf(address(fwd)), 0);
    }
}
