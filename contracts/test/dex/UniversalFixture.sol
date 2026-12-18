// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {
    MockFeeConfig,
    MockWETH9,
    MockV3PathRouter,
    MockV4SwapManager,
    MockSwapVenue,
    MaliciousSwapVenue,
    HoneypotERC20,
    MockV2Factory,
    MockV2Pair
} from "./mocks/UniversalMocks.sol";

/// @notice Real economics contracts (FeeCollector -> RevenueRouter 40/50/10) + OmegaUniversalSwapAdapter + mock venues.
///         Fee assets: w9 (WETH stand-in with deposit/withdraw), usdc, usdg (both stable). Long-tail tokens: meme,
///         meme2, fot (5% transfer tax), honey (cannot be sold). None of the long-tail tokens is listed anywhere.
abstract contract UniversalFixture is EconomicsFixture {
    bytes32 internal constant UNI_SWAP = keccak256("omega.product.dex.swap.universal.local");
    uint16 internal constant STD_BPS = 30;
    uint16 internal constant STABLE_BPS = 10;
    uint64 internal constant VENUE_DELAY = 2 days;
    uint24 internal constant F = 3000;

    U internal uni;
    MockFeeConfig internal feeCfg;
    MockWETH9 internal w9;
    MockERC20 internal usdg;
    MockERC20 internal meme;
    MockERC20 internal meme2;
    FeeOnTransferERC20 internal fot;
    HoneypotERC20 internal honey;
    MockV3PathRouter internal v3;
    MockV4SwapManager internal pm;
    MockSwapVenue internal venue;
    MaliciousSwapVenue internal badVenue;
    MockV2Factory internal v2;
    address internal hookOk; // a v4 hook contract that gets allowlisted
    address internal hookBad; // never allowlisted

    address internal trader;
    uint256 internal traderPk;
    address internal venueGuardian = makeAddr("venueGuardian");
    uint256 internal nonceCounter;

    function setUp() public virtual override {
        super.setUp();
        (trader, traderPk) = makeAddrAndKey("trader");
        w9 = new MockWETH9();
        usdg = new MockERC20("Mock USDG (test)", "tUSDG", 6);
        meme = new MockERC20("Meme (test)", "MEME", 18);
        meme2 = new MockERC20("Meme Two (test)", "MEME2", 9);
        fot = new FeeOnTransferERC20(500);
        honey = new HoneypotERC20();
        vm.startPrank(admin);
        registry.listAsset(address(w9), AssetRegistry.TokenClass.StandardERC20, 7);
        registry.listAsset(address(usdg), AssetRegistry.TokenClass.StandardERC20, 7);
        vm.stopPrank();

        feeCfg = new MockFeeConfig();
        feeCfg.set(keccak256("SWAP_STANDARD"), STD_BPS);
        feeCfg.set(keccak256("SWAP_STABLE"), STABLE_BPS);

        address[] memory stables = new address[](2);
        stables[0] = address(usdc);
        stables[1] = address(usdg);
        uni = new U(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI_SWAP, address(w9), stables, VENUE_DELAY);
        vm.startPrank(admin);
        uni.grantRole(uni.VENUE_MANAGER_ROLE(), admin);
        uni.grantRole(uni.VENUE_GUARDIAN_ROLE(), venueGuardian);
        collector.registerProduct(UNI_SWAP, address(uni), keccak256("universal swap fee methodology (local)"));
        vm.stopPrank();

        v3 = new MockV3PathRouter();
        _seedV3(address(w9), address(meme), 1_000e18, 10_000_000e18);
        _seedV3(address(usdc), address(w9), 3_000_000e6, 1_000e18);
        _seedV3(address(usdc), address(meme2), 1_000_000e6, 1_000_000e9);
        _seedV3(address(w9), address(meme2), 300e18, 1_000_000e9);
        _seedV3(address(w9), address(fot), 100e18, 1_000_000e18);
        _seedV3(address(w9), address(honey), 100e18, 1_000_000e18);
        _seedV3(address(usdc), address(usdg), 1_000_000e6, 1_000_000e6);
        honey.setExempt(address(v3), true);

        pm = new MockV4SwapManager();
        hookOk = address(new MockERC20("hook stand-in", "HOOK", 18)); // any contract with code
        hookBad = address(new MockERC20("bad hook stand-in", "BADHOOK", 18));
        _seedV4(_key(address(0), address(meme), address(0)), 500e18, 5_000_000e18);
        _seedV4(_key(address(usdc), address(meme), address(0)), 1_000_000e6, 3_000_000e18);
        _seedV4(_key(address(0), address(meme2), hookOk), 100e18, 300_000e9);
        _seedV4(_key(address(0), address(meme2), hookBad), 100e18, 300_000e9);

        venue = new MockSwapVenue();
        _seedVenue(venue, address(w9), address(meme), 100e18, 1_000_000e18);
        badVenue = new MaliciousSwapVenue();
        _seedVenue(MockSwapVenue(address(badVenue)), address(w9), address(meme), 100e18, 1_000_000e18);

        _enable(address(v3), uni.KIND_V3());
        _enable(address(pm), uni.KIND_V4());
        _enable(address(venue), uni.KIND_VENUE());
        _enable(address(badVenue), uni.KIND_VENUE());
        _enable(hookOk, uni.KIND_V4_HOOK());

        v2 = new MockV2Factory();
        _seedV2(address(w9), address(meme), 200e18, 2_000_000e18);
        _seedV2(address(meme), address(meme2), 1_000_000e18, 1_000_000e9);
        _seedV2(address(w9), address(fot), 50e18, 500_000e18);
        _enable(address(v2), uni.KIND_V2());

        vm.deal(trader, 100e18);
        vm.prank(trader);
        w9.deposit{value: 50e18}();
        usdc.mint(trader, 1_000_000e6);
        usdg.mint(trader, 1_000_000e6);
        meme.mint(trader, 1_000_000e18);
        meme2.mint(trader, 1_000_000e9);
        fot.mint(trader, 1_000_000e18);
        vm.startPrank(trader);
        w9.approve(address(uni), type(uint256).max);
        usdc.approve(address(uni), type(uint256).max);
        usdg.approve(address(uni), type(uint256).max);
        meme.approve(address(uni), type(uint256).max);
        meme2.approve(address(uni), type(uint256).max);
        fot.approve(address(uni), type(uint256).max);
        honey.approve(address(uni), type(uint256).max);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- setup helpers

    function _seedV3(address a, address b, uint256 ra, uint256 rb) internal {
        _fund(a, address(v3), ra);
        _fund(b, address(v3), rb);
        v3.seedPool(a, b, F, ra, rb);
    }

    function _fund(address token, address to, uint256 amt) internal {
        if (token == address(w9)) {
            vm.deal(address(this), amt);
            w9.deposit{value: amt}();
            w9.transfer(to, amt);
        } else {
            MockERC20(token).mint(to, amt);
        }
    }

    function _key(address a, address b, address hooks) internal pure returns (IV4PoolManagerSwap.PoolKey memory k) {
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        k = IV4PoolManagerSwap.PoolKey({currency0: c0, currency1: c1, fee: F, tickSpacing: 60, hooks: hooks});
    }

    function _seedV4(IV4PoolManagerSwap.PoolKey memory k, uint256 a0, uint256 a1) internal {
        if (k.currency0 == address(0)) vm.deal(address(pm), address(pm).balance + a0);
        else MockERC20(k.currency0).mint(address(pm), a0);
        MockERC20(k.currency1).mint(address(pm), a1);
        pm.seed(k, a0, a1);
    }

    function _seedVenue(MockSwapVenue v, address a, address b, uint256 ra, uint256 rb) internal {
        _fund(a, address(v), ra);
        _fund(b, address(v), rb);
        v.seed(a, b, ra, rb);
    }

    function _seedV2(address a, address b, uint256 ra, uint256 rb) internal {
        MockV2Pair p = MockV2Pair(v2.createPair(a, b));
        _fund(a, address(p), ra);
        _fund(b, address(p), rb);
        p.sync();
    }

    function _v2Quote(address[] memory path, uint256 amountIn) internal view returns (uint256 out) {
        out = amountIn;
        for (uint256 i = 0; i + 1 < path.length; ++i) {
            MockV2Pair p = MockV2Pair(v2.getPair(path[i], path[i + 1]));
            (uint112 r0, uint112 r1,) = p.getReserves();
            (uint256 rIn, uint256 rOut) = path[i] == p.token0() ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
            out = out * 997 * rOut / (rIn * 1000 + out * 997);
        }
    }

    function _v2Leg(address[] memory path) internal view returns (U.Leg memory) {
        return U.Leg({kind: uni.KIND_V2(), venue: address(v2), tokenIn: path[0], tokenOut: path[path.length - 1], data: abi.encode(path)});
    }

    function _p(address a, address b) internal pure returns (address[] memory r) {
        r = new address[](2);
        (r[0], r[1]) = (a, b);
    }

    function _p3(address a, address b, address c) internal pure returns (address[] memory r) {
        r = new address[](3);
        (r[0], r[1], r[2]) = (a, b, c);
    }

    function _enable(address v, uint8 kind) internal {
        vm.prank(admin);
        uni.proposeVenue(v, kind);
        vm.warp(block.timestamp + VENUE_DELAY);
        uni.enableVenue(v);
    }

    // ---------------------------------------------------------------- route helpers

    function _path2(address a, address b) internal pure returns (bytes memory) {
        return abi.encodePacked(a, F, b);
    }

    function _path3(address a, address b, address c) internal pure returns (bytes memory) {
        return abi.encodePacked(a, F, b, F, c);
    }

    function _v3Leg(bytes memory path, address tokenIn, address tokenOut) internal view returns (U.Leg memory) {
        return U.Leg({kind: uni.KIND_V3(), venue: address(v3), tokenIn: tokenIn, tokenOut: tokenOut, data: path});
    }

    function _v4Leg(U.V4Hop[] memory hops, address tokenIn, address tokenOut) internal view returns (U.Leg memory) {
        return U.Leg({kind: uni.KIND_V4(), venue: address(pm), tokenIn: tokenIn, tokenOut: tokenOut, data: abi.encode(hops)});
    }

    function _hop(IV4PoolManagerSwap.PoolKey memory k, bool z) internal pure returns (U.V4Hop[] memory h) {
        h = new U.V4Hop[](1);
        h[0] = U.V4Hop({key: k, zeroForOne: z});
    }

    function _venueLeg(address v, address tokenIn, address tokenOut) internal view returns (U.Leg memory) {
        return U.Leg({kind: uni.KIND_VENUE(), venue: v, tokenIn: tokenIn, tokenOut: tokenOut, data: ""});
    }

    function _one(U.Leg memory a) internal pure returns (U.Leg[] memory l) {
        l = new U.Leg[](1);
        l[0] = a;
    }

    function _two(U.Leg memory a, U.Leg memory b) internal pure returns (U.Leg[] memory l) {
        l = new U.Leg[](2);
        l[0] = a;
        l[1] = b;
    }

    /// @dev Builds a quote with the fee token and rate the adapter derives today and minOut = 1.
    function _q(address tokenIn, address tokenOut, uint256 amountIn, U.Leg[] memory legs)
        internal
        returns (U.UniversalSwapQuote memory q)
    {
        q.user = trader;
        q.tokenIn = tokenIn;
        q.tokenOut = tokenOut;
        q.amountIn = amountIn;
        q.legs = legs;
        address mid = legs.length == 2 ? legs[0].tokenOut : address(0);
        try uni.feeSideFor(tokenIn, mid, tokenOut) returns (U.FeeSide, address ft) {
            q.feeToken = ft;
        } catch {
            q.feeToken = address(w9);
        }
        q.feeBps = uni.currentFeeBps(tokenIn, tokenOut);
        q.minAmountOut = 1;
        q.recipient = trader;
        q.nonce = ++nonceCounter;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function _sign(uint256 pk, U.UniversalSwapQuote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, uni.quoteHash(q));
        return abi.encodePacked(r, s, v);
    }

    function _swap(U.UniversalSwapQuote memory q) internal returns (uint256 out, bytes32 rid) {
        vm.prank(q.user);
        (out, rid) = uni.swap(q, "");
    }

    function _bal(address token, address who) internal view returns (uint256) {
        return MockERC20(token).balanceOf(who);
    }

    function _assertAdapterClean() internal view {
        address[8] memory t =
            [address(w9), address(usdc), address(usdg), address(meme), address(meme2), address(fot), address(honey), address(weth)];
        for (uint256 i = 0; i < t.length; ++i) {
            assertEq(MockERC20(t[i]).balanceOf(address(uni)), 0, "adapter holds a token");
            assertEq(MockERC20(t[i]).allowance(address(uni), address(v3)), 0, "allowance v3");
            assertEq(MockERC20(t[i]).allowance(address(uni), address(venue)), 0, "allowance venue");
            assertEq(MockERC20(t[i]).allowance(address(uni), address(badVenue)), 0, "allowance badVenue");
            assertEq(MockERC20(t[i]).allowance(address(uni), address(collector)), 0, "allowance collector");
            assertEq(MockERC20(t[i]).allowance(address(uni), address(v2)), 0, "allowance v2");
        }
        assertEq(address(uni).balance, 0, "adapter holds ETH");
    }

    receive() external payable {}
}
