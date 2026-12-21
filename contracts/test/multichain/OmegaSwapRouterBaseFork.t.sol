// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";
import {RemoteChainFork} from "./RemoteChainFork.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../src/dex/OmegaSwapRouter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {OmegaAcrossFeeForwarder, IFeeCollectorRelease} from "../../src/fees/OmegaAcrossFeeForwarder.sol";
import {IAcrossSpokePoolV3} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";

interface IERC20B {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IQuoterV2B {
    struct P {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(P memory p) external returns (uint256, uint160, uint32, uint256);
}

/// Omega swaps on a remote chain (Base by default; Arbitrum One, OP Mainnet, Ethereum with OMEGA_REMOTE_CHAIN), end to end
/// on a fork: the fee core (AssetRegistry, FeeCollector, OmegaFeeConfig with the Robinhood Chain rates, payments
/// OmegaFeeSink), the OmegaSwapRouter on the chain's Uniswap v3 / v4 / v2, and the OmegaAcrossFeeForwarder that takes the
/// collected fees to Robinhood Chain. Addresses come from deploy/<chain>.config.json (RemoteChainFork).
/// Opt-in:  OMEGA_FORK=1 [OMEGA_REMOTE_CHAIN=arbitrum] [OMEGA_FORK_RPC=http://127.0.0.1:8742]
///            forge test --match-contract OmegaSwapRouterBaseFork -vv
contract OmegaSwapRouterBaseForkTest is RemoteChainFork {
    // From the chain's deploy config (Uniswap addresses from docs.uniswap.org, codehashes checked on chain 2026-12-21).
    address internal WETH;
    address internal USDC;
    address internal SWAP_ROUTER02;
    address internal QUOTER_V2;
    address internal POOL_MANAGER;
    address internal V2_FACTORY;
    address internal SPOKE;
    string internal chainName;

    bytes32 internal constant PAYMENTS_PID = keccak256("omega.product.payments.fees.v1");
    bytes32 internal constant FUNDS_DEPOSITED = keccak256(
        "FundsDeposited(bytes32,bytes32,uint256,uint256,uint256,uint256,uint32,uint32,uint32,bytes32,bytes32,bytes32,bytes)"
    );

    bool internal forked;
    address internal admin = makeAddr("baseAdmin");
    address internal user = makeAddr("base-swap-user");
    FeeCollector internal collector;
    OmegaFeeConfig internal feeConfig;
    OmegaFeeSink internal sink;
    OmegaAcrossFeeForwarder internal fwd;
    R internal sr;
    uint256 internal nonce;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        RemoteChain memory c = _forkRemote();
        WETH = c.weth;
        USDC = c.usdc;
        SWAP_ROUTER02 = c.swapRouter02;
        QUOTER_V2 = c.quoterV2;
        POOL_MANAGER = c.poolManager;
        V2_FACTORY = c.v2Factory;
        SPOKE = c.spokePool;
        chainName = c.name;
        forked = true;
        _deployBaseCore();
        vm.deal(user, 20 ether);
        vm.prank(user);
        IERC20B(USDC).approve(address(sr), type(uint256).max);
        vm.prank(user);
        IERC20B(WETH).approve(address(sr), type(uint256).max);
    }

    /// What the Base deployment plan does, in order; every role ends with the admin.
    function _deployBaseCore() internal {
        AssetRegistry registry = new AssetRegistry(admin);
        collector = new FeeCollector(admin, registry);
        sink = new OmegaFeeSink(collector, PAYMENTS_PID);
        bytes32[] memory p = new bytes32[](2);
        uint16[] memory b = new uint16[](2);
        (p[0], b[0]) = (keccak256("SWAP_STANDARD"), 30); // the live Robinhood Chain rates
        (p[1], b[1]) = (keccak256("SWAP_STABLE"), 10);
        address[] memory stables = new address[](1);
        stables[0] = USDC;
        feeConfig = new OmegaFeeConfig(admin, admin, address(sink), p, b, stables);
        vm.startPrank(admin);
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), admin);
        registry.listAsset(Economics.NATIVE, AssetRegistry.TokenClass.Native, 1);
        registry.listAsset(WETH, AssetRegistry.TokenClass.StandardERC20, 1);
        registry.listAsset(USDC, AssetRegistry.TokenClass.StandardERC20, 1);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), admin);
        collector.registerProduct(PAYMENTS_PID, address(sink), keccak256("omega payments fees (Base)"));
        vm.stopPrank();
        address[] memory ins = new address[](3);
        address[] memory outs = new address[](3);
        (ins[0], outs[0]) = (Economics.NATIVE, RH_WETH);
        (ins[1], outs[1]) = (WETH, RH_WETH);
        (ins[2], outs[2]) = (USDC, RH_USDG);
        fwd = new OmegaAcrossFeeForwarder(
            IFeeCollectorRelease(address(collector)), IAcrossSpokePoolV3(SPOKE), 4663, RH_SINK, 1 hours, ins, outs
        );
        vm.prank(admin);
        collector.bindRouter(address(fwd));
        address[] memory v = new address[](3);
        uint8[] memory k = new uint8[](3);
        (v[0], k[0]) = (SWAP_ROUTER02, 0);
        (v[1], k[1]) = (POOL_MANAGER, 1);
        (v[2], k[2]) = (V2_FACTORY, 4);
        sr = new R(admin, collector, IOmegaFeeConfig(address(feeConfig)), bytes32(0), address(sink), WETH, stables, 2 days, v, k, address(0));
    }

    function _q(address tokenIn, address tokenOut, uint256 amountIn, U.Leg memory leg) internal returns (U.UniversalSwapQuote memory q) {
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = leg;
        q.user = user;
        q.tokenIn = tokenIn;
        q.tokenOut = tokenOut;
        q.amountIn = amountIn;
        q.legs = legs;
        (, q.feeToken) = sr.feeSideFor(tokenIn, address(0), tokenOut);
        q.feeBps = sr.currentFeeBps(tokenIn, tokenOut);
        q.minAmountOut = 1;
        q.recipient = user;
        q.nonce = ++nonce;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function _v3(address a, address b) internal view returns (U.Leg memory) {
        return U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: a, tokenOut: b, data: abi.encodePacked(a, uint24(500), b)});
    }

    function _bal(address t, address who) internal view returns (uint256) {
        return IERC20B(t).balanceOf(who);
    }

    function _routerEmpty() internal view {
        assertEq(_bal(WETH, address(sr)), 0, "router holds WETH");
        assertEq(_bal(USDC, address(sr)), 0, "router holds USDC");
        assertEq(address(sr).balance, 0, "router holds ETH");
    }

    // ---------------------------------------------------------------- tests

    function test_routerOnBase_readsTheBaseFeeTable() public onlyFork {
        assertEq(sr.FEE_SINK(), address(sink));
        assertEq(sr.FEE_PRODUCT(), PAYMENTS_PID);
        assertEq(sr.PONS_V2_VENUE(), address(0), "no Pons on a remote chain");
        assertEq(sr.currentFeeBps(WETH, USDC), 30);
        assertTrue(sr.isVenue(SWAP_ROUTER02, 0) && sr.isVenue(POOL_MANAGER, 1) && sr.isVenue(V2_FACTORY, 4));
        assertTrue(sr.hasRole(sr.DEFAULT_ADMIN_ROLE(), admin));
        assertFalse(sr.hasRole(sr.DEFAULT_ADMIN_ROLE(), address(this)), "deployer holds no role");
    }

    /// ETH -> USDC on Uniswap v3 (0.05% pool): 0.30% fee in WETH to the Base sink; output equals QuoterV2 for the net.
    function test_v3_ethToUsdc_exactFee_matchesQuoter() public onlyFork {
        uint256 amt = 0.05 ether;
        U.UniversalSwapQuote memory q = _q(WETH, USDC, amt, _v3(WETH, USDC));
        uint256 fee = amt * 30 / 10_000;
        (uint256 expected,,,) = IQuoterV2B(QUOTER_V2).quoteExactInputSingle(IQuoterV2B.P(WETH, USDC, amt - fee, 500, 0));
        uint256 u0 = _bal(USDC, user);
        vm.prank(user);
        (uint256 out,) = sr.swap{value: amt}(q, "");
        assertEq(out, expected, "QuoterV2 output for amountIn - fee");
        assertEq(_bal(USDC, user) - u0, expected);
        assertEq(_bal(WETH, address(sink)), fee, "0.30% to the Base payments sink");
        _routerEmpty();
    }

    /// USDC -> ETH (native out): fee in USDC from the input.
    function test_v3_usdcToEth_native_exactFee() public onlyFork {
        deal(USDC, user, 200e6);
        U.UniversalSwapQuote memory q = _q(USDC, WETH, 100e6, _v3(USDC, WETH));
        assertEq(q.feeToken, USDC);
        uint256 e0 = user.balance;
        vm.prank(user);
        (uint256 out,) = sr.swapToEth(q);
        assertGt(out, 0);
        assertEq(user.balance - e0, out, "native ETH delivered");
        assertEq(_bal(USDC, address(sink)), 100e6 * 30 / 10_000, "0.30 USDC to the Base sink");
        _routerEmpty();
    }

    /// ETH -> USDC on Uniswap v4 (hookless native ETH / USDC pool, 0.05%).
    function test_v4_hookless_ethToUsdc() public onlyFork {
        IV4PoolManagerSwap.PoolKey memory key =
            IV4PoolManagerSwap.PoolKey({currency0: address(0), currency1: USDC, fee: 500, tickSpacing: 10, hooks: address(0)});
        U.V4Hop[] memory h = new U.V4Hop[](1);
        h[0] = U.V4Hop({key: key, zeroForOne: true});
        U.UniversalSwapQuote memory q =
            _q(WETH, USDC, 0.02 ether, U.Leg({kind: 1, venue: POOL_MANAGER, tokenIn: WETH, tokenOut: USDC, data: abi.encode(h)}));
        uint256 u0 = _bal(USDC, user);
        vm.prank(user);
        (uint256 out,) = sr.swap{value: 0.02 ether}(q, "");
        assertGt(out, 0);
        assertEq(_bal(USDC, user) - u0, out);
        assertEq(_bal(WETH, address(sink)), 0.02 ether * 30 / 10_000);
        _routerEmpty();
    }

    /// ETH -> USDC on Uniswap v2.
    function test_v2_ethToUsdc() public onlyFork {
        address[] memory path = new address[](2);
        (path[0], path[1]) = (WETH, USDC);
        U.UniversalSwapQuote memory q =
            _q(WETH, USDC, 0.01 ether, U.Leg({kind: 4, venue: V2_FACTORY, tokenIn: WETH, tokenOut: USDC, data: abi.encode(path)}));
        vm.prank(user);
        (uint256 out,) = sr.swap{value: 0.01 ether}(q, "");
        assertGt(out, 0);
        _routerEmpty();
    }

    /// The whole fee path: swap -> Base sink -> flush -> Base FeeCollector -> forwarder -> Across deposit to the
    /// Robinhood Chain fee sink (where the 40 / 50 / 10 split runs).
    function test_swapFee_reachesRobinhoodChainOverAcross() public onlyFork {
        uint256 amt = 1 ether;
        U.UniversalSwapQuote memory q = _q(WETH, USDC, amt, _v3(WETH, USDC));
        vm.prank(user);
        sr.swap{value: amt}(q, "");
        uint256 fee = amt * 30 / 10_000;
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = sink.flush(WETH);
        assertEq(_bal(WETH, address(collector)), fee);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.recordLogs();
        fwd.settleAndBridge(
            WETH,
            keys,
            block.timestamp - 1 hours,
            1,
            OmegaAcrossFeeForwarder.Quote(fee * 9_990 / 10_000, address(0), uint32(block.timestamp), uint32(block.timestamp + 2 hours), 0)
        );
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != SPOKE || logs[i].topics[0] != FUNDS_DEPOSITED) continue;
            (bytes32 it, bytes32 ot, uint256 ia,,,,, bytes32 rcp,,) =
                abi.decode(logs[i].data, (bytes32, bytes32, uint256, uint256, uint32, uint32, uint32, bytes32, bytes32, bytes));
            assertEq(address(uint160(uint256(it))), WETH);
            assertEq(address(uint160(uint256(ot))), RH_WETH);
            assertEq(ia, fee);
            assertEq(uint256(logs[i].topics[1]), 4663);
            assertEq(address(uint160(uint256(rcp))), RH_SINK);
            found = true;
        }
        assertTrue(found, "Across deposit to Robinhood Chain");
        assertEq(_bal(WETH, address(collector)), 0);
        assertEq(_bal(WETH, address(fwd)), 0);
    }

    /// A venue added after deployment waits two days, as on Robinhood Chain.
    function test_laterVenue_waitsTwoDays() public onlyFork {
        vm.startPrank(admin);
        sr.grantRole(sr.VENUE_MANAGER_ROLE(), admin);
        address extra = QUOTER_V2; // any contract; never enabled in time here
        sr.proposeVenue(extra, 2);
        vm.stopPrank();
        vm.expectRevert();
        sr.enableVenue(extra);
        assertFalse(sr.isVenue(extra, 2));
    }
}
