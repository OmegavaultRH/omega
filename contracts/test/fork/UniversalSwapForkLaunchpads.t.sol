// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {UniversalSwapForkTest, IERC20U} from "./UniversalSwapFork.t.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {OmegaPonsV2Venue} from "../../src/dex/venues/OmegaPonsV2Venue.sol";

interface IPonsCurveView {
    function getReserves() external view returns (uint256, uint256);
    function feeBps() external view returns (uint256);
    function creatorTaxBps() external view returns (uint256);
}

interface IV4QuoterL {
    struct QuoteExactSingleParams {
        IV4PoolManagerSwap.PoolKey poolKey;
        bool zeroForOne;
        uint128 exactAmount;
        bytes hookData;
    }

    function quoteExactInputSingle(QuoteExactSingleParams memory params) external returns (uint256, uint256);
}

interface IV2PairL {
    function getReserves() external view returns (uint112, uint112, uint32);
    function token0() external view returns (address);
}

/// @notice Fork tests for the venues added after the research note docs/research/tokens-and-launchpads-4663.md:
///         Uniswap v2, Pons v3 (v4 pool + Pons v3 hook), Pons v2 bonding curve (OmegaPonsV2Venue), v4 trap-pool refusal.
///         Token addresses are real 4663 tokens picked on 2026-12-14; override with env if they move on.
contract UniversalSwapForkLaunchpadsTest is UniversalSwapForkTest {
    address internal constant V2_FACTORY = 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f;
    address internal constant PONS_V2_FACTORY = 0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e;
    address internal constant PONS_V3_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address internal constant PONS_V2_HOOK = 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044;

    address internal v2Token; // WARREN: WETH pair on Uniswap v2
    address internal ponsV3Token; // Pons v3 launch, native ETH v4 pool with the Pons v3 hook
    address internal ponsV2Token; // Pons v2 ETH launch still on its curve
    address internal ponsV2Curve;
    OmegaPonsV2Venue internal pv;

    function setUp() public override {
        super.setUp();
        if (!forked) return;
        v2Token = vm.envOr("OMEGA_FORK_V2_TOKEN", address(0xcaCa6F820d5f6127B1afF82115cE7d48849b5469));
        ponsV3Token = vm.envOr("OMEGA_FORK_PONS_V3_TOKEN", address(0xF1055bdA22dd84074C83f82B9f2645F330ca5Dae));
        ponsV2Token = vm.envOr("OMEGA_FORK_PONS_V2_TOKEN", address(0xD2AE05e3E85737967C349D6Eccb3792E412cc189));
        ponsV2Curve = vm.envOr("OMEGA_FORK_PONS_V2_CURVE", address(0xB8aD135ED6Ba79AA7D566042F5457337ecfAd595));

        pv = new OmegaPonsV2Venue(address(uni), PONS_V2_FACTORY, WETH);
        vm.startPrank(admin);
        uni.proposeVenue(V2_FACTORY, uni.KIND_V2());
        uni.proposeVenue(PONS_V3_HOOK, uni.KIND_V4_HOOK());
        uni.proposeVenue(PONS_V2_HOOK, uni.KIND_V4_HOOK());
        uni.proposeVenue(address(pv), uni.KIND_VENUE());
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        uni.enableVenue(V2_FACTORY);
        uni.enableVenue(PONS_V3_HOOK);
        uni.enableVenue(PONS_V2_HOOK);
        uni.enableVenue(address(pv));

        vm.startPrank(user);
        IERC20U(v2Token).approve(address(uni), type(uint256).max);
        IERC20U(ponsV3Token).approve(address(uni), type(uint256).max);
        IERC20U(ponsV2Token).approve(address(uni), type(uint256).max);
        vm.stopPrank();
    }

    function _cleanExtra(address t) internal view {
        _assertClean();
        assertEq(_bal(t, address(uni)), 0, "adapter holds launch token");
        assertEq(_bal(t, address(pv)), 0, "venue holds launch token");
        assertEq(_bal(WETH, address(pv)), 0, "venue holds WETH");
        assertEq(address(pv).balance, 0, "venue holds ETH");
    }

    // ---------------------------------------------------------------- Uniswap v2

    function _v2Out(address tin, address tout, uint256 amountIn) internal view returns (uint256) {
        address pair = IUniswapV2FactoryL(V2_FACTORY).getPair(tin, tout);
        (uint112 r0, uint112 r1,) = IV2PairL(pair).getReserves();
        (uint256 rIn, uint256 rOut) = IV2PairL(pair).token0() == tin ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        return amountIn * 997 * rOut / (rIn * 1000 + amountIn * 997);
    }

    function _legV2(address tin, address tout) internal view returns (U.Leg memory) {
        address[] memory p = new address[](2);
        (p[0], p[1]) = (tin, tout);
        return U.Leg({kind: uni.KIND_V2(), venue: V2_FACTORY, tokenIn: tin, tokenOut: tout, data: abi.encode(p)});
    }

    function test_fork_v2_buyAndSell_realPair() public onlyFork {
        uint256 amountIn = 0.01 ether;
        uint256 expected = _v2Out(WETH, v2Token, amountIn - amountIn * 30 / 10_000);
        (uint256 out,) = _swap(_q(WETH, v2Token, amountIn, _one(_legV2(WETH, v2Token)), expected));
        // exact for a standard token; a taxed token would land below and the minimum would catch it
        assertEq(out, expected, "v2 delivered == x*y=k quote");
        uint256 gross = _v2Out(v2Token, WETH, out);
        (uint256 back, bytes32 rid) = _swap(_q(v2Token, WETH, out, _one(_legV2(v2Token, WETH)), 1));
        assertEq(back, gross - gross * 30 / 10_000);
        assertEq(_receipt(rid).asset, WETH);
        _cleanExtra(v2Token);
    }

    // ---------------------------------------------------------------- Pons v3 (v4 pool, Pons v3 hook)

    function _ponsV3Key() internal view returns (IV4PoolManagerSwap.PoolKey memory) {
        return IV4PoolManagerSwap.PoolKey({currency0: address(0), currency1: ponsV3Token, fee: 0, tickSpacing: 200, hooks: PONS_V3_HOOK});
    }

    function _legHook(IV4PoolManagerSwap.PoolKey memory k, bool zf1, address tin, address tout) internal pure returns (U.Leg memory) {
        U.V4Hop[] memory h = new U.V4Hop[](1);
        h[0] = U.V4Hop({key: k, zeroForOne: zf1});
        return U.Leg({kind: 1, venue: V4_POOL_MANAGER, tokenIn: tin, tokenOut: tout, data: abi.encode(h)});
    }

    function test_fork_ponsV3_buyAndSell_throughApprovedHook_matchesQuoter() public onlyFork {
        IV4PoolManagerSwap.PoolKey memory k = _ponsV3Key();
        uint256 amountIn = 0.002 ether;
        (uint256 quoted,) = IV4QuoterL(V4_QUOTER).quoteExactInputSingle(
            IV4QuoterL.QuoteExactSingleParams({poolKey: k, zeroForOne: true, exactAmount: uint128(amountIn - amountIn * 30 / 10_000), hookData: ""})
        );
        (uint256 out,) = _swap(_q(WETH, ponsV3Token, amountIn, _one(_legHook(k, true, WETH, ponsV3Token)), quoted));
        assertEq(out, quoted, "hooked pool delivered == v4 Quoter (hook fee included)");
        (uint256 back,) = _swap(_q(ponsV3Token, WETH, out, _one(_legHook(k, false, ponsV3Token, WETH)), 1));
        assertGt(back, 0);
        assertLt(back, amountIn);
        _cleanExtra(ponsV3Token);
    }

    function test_fork_unknownHook_refused() public onlyFork {
        IV4PoolManagerSwap.PoolKey memory k = _ponsV3Key();
        k.hooks = 0x2c668601193e4A081DD82604785e436AFf6a2aCC; // unidentified launchpad hook with before-swap rights
        U.UniversalSwapQuote memory q = _q(WETH, ponsV3Token, 0.001 ether, _one(_legHook(k, true, WETH, ponsV3Token)), 1);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, k.hooks, uint8(3)));
        uni.swap(q, "");
    }

    function test_fork_trapFeePool_refused() public onlyFork {
        IV4PoolManagerSwap.PoolKey memory k =
            IV4PoolManagerSwap.PoolKey({currency0: address(0), currency1: JEPA, fee: 800_000, tickSpacing: 200, hooks: address(0)});
        U.UniversalSwapQuote memory q = _q(WETH, JEPA, 0.001 ether, _one(_legHook(k, true, WETH, JEPA)), 1);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(U.V4FeeTooHigh.selector, uint24(800_000)));
        uni.swap(q, "");
    }

    // ---------------------------------------------------------------- Pons v2 bonding curve

    function _legCurve(address tin, address tout) internal view returns (U.Leg memory) {
        return U.Leg({kind: uni.KIND_VENUE(), venue: address(pv), tokenIn: tin, tokenOut: tout, data: abi.encode(ponsV2Curve)});
    }

    function _curveBuy(uint256 quoteIn) internal view returns (uint256) {
        (uint256 qr, uint256 tr) = IPonsCurveView(ponsV2Curve).getReserves();
        uint256 fees = IPonsCurveView(ponsV2Curve).feeBps() + IPonsCurveView(ponsV2Curve).creatorTaxBps();
        uint256 net = quoteIn - quoteIn * fees / 10_000;
        return tr * net / (qr + net);
    }

    function _curveSell(uint256 tokensIn) internal view returns (uint256) {
        (uint256 qr, uint256 tr) = IPonsCurveView(ponsV2Curve).getReserves();
        uint256 fees = IPonsCurveView(ponsV2Curve).feeBps() + IPonsCurveView(ponsV2Curve).creatorTaxBps();
        uint256 gross = qr * tokensIn / (tr + tokensIn);
        return gross - gross * fees / 10_000;
    }

    function test_fork_ponsV2Curve_buyAndSell_omegaFeeInWeth() public onlyFork {
        (address curve,, uint256 phase, bool exists) = pv.launchOf(ponsV2Token);
        assertTrue(exists && phase == 0 && curve == ponsV2Curve, "token is on its Pons v2 curve");
        uint256 amountIn = 0.002 ether;
        uint256 fee = amountIn * 30 / 10_000;
        uint256 expected = _curveBuy(amountIn - fee);
        uint256 c0 = _bal(WETH, address(collector));
        (uint256 out,) = _swap(_q(WETH, ponsV2Token, amountIn, _one(_legCurve(WETH, ponsV2Token)), expected * 999 / 1000));
        assertApproxEqRel(out, expected, 1e14, "curve formula within 0.01%");
        assertEq(_bal(WETH, address(collector)) - c0, fee, "OMEGA fee is a separate WETH transfer");
        _cleanExtra(ponsV2Token);

        uint256 gross = _curveSell(out);
        (uint256 back, bytes32 rid) = _swap(_q(ponsV2Token, WETH, out, _one(_legCurve(ponsV2Token, WETH)), 1));
        assertApproxEqRel(back, gross - gross * 30 / 10_000, 1e14);
        assertEq(_receipt(rid).asset, WETH);
        _cleanExtra(ponsV2Token);
    }

    function test_fork_ponsV2Curve_nativeEthBuy() public onlyFork {
        U.UniversalSwapQuote memory q = _q(WETH, ponsV2Token, 0.001 ether, _one(_legCurve(WETH, ponsV2Token)), 1);
        vm.prank(user);
        (uint256 out,) = uni.swap{value: 0.001 ether}(q, "");
        assertGt(out, 0);
        _cleanExtra(ponsV2Token);
    }
}

interface IUniswapV2FactoryL {
    function getPair(address, address) external view returns (address);
}
