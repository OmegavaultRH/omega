// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {UniversalFixture} from "./UniversalFixture.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaPonsV2Venue} from "../../src/dex/venues/OmegaPonsV2Venue.sol";
import {MockPonsFactory, MockPonsCurve} from "./mocks/PonsMocks.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

contract OmegaPonsV2VenueTest is UniversalFixture {
    MockPonsFactory internal pons;
    OmegaPonsV2Venue internal pv;
    MockERC20 internal plt; // ETH-paired launch
    MockPonsCurve internal curve;
    MockERC20 internal plu; // USDG-paired launch
    MockPonsCurve internal curveU;

    function setUp() public override {
        super.setUp();
        pons = new MockPonsFactory();
        (plt, curve) = pons.launch(address(0), 1.68 ether, 1_000_000_000e18, 714_285_714e18);
        (plu, curveU) = pons.launch(address(usdg), 3_000e6, 1_000_000_000e18, 714_285_714e18);
        pv = new OmegaPonsV2Venue(address(uni), address(pons), address(w9));
        _enable(address(pv), uni.KIND_VENUE());
        vm.startPrank(trader);
        plt.approve(address(uni), type(uint256).max);
        plu.approve(address(uni), type(uint256).max);
        vm.stopPrank();
    }

    function _leg(address tin, address tout, address c) internal view returns (U.Leg memory) {
        return U.Leg({kind: uni.KIND_VENUE(), venue: address(pv), tokenIn: tin, tokenOut: tout, data: abi.encode(c)});
    }

    function _clean() internal view {
        _assertAdapterClean();
        assertEq(address(pv).balance, 0, "venue ETH");
        assertEq(w9.balanceOf(address(pv)), 0, "venue WETH");
        assertEq(plt.balanceOf(address(pv)), 0, "venue PLT");
        assertEq(usdg.balanceOf(address(pv)), 0, "venue USDG");
        assertEq(plt.allowance(address(pv), address(curve)), 0, "venue allowance");
        assertEq(usdg.allowance(address(pv), address(curveU)), 0, "venue allowance usdg");
    }

    function test_buy_wethIn_inputFee_exactCurveMath() public {
        uint256 amt = 0.01 ether;
        uint256 fee = amt * uint256(STD_BPS) / 10_000;
        (uint256 expected,) = curve.quoteBuy(amt - fee);
        uint256 c0 = w9.balanceOf(address(collector));
        (uint256 out,) = _swap(_q(address(w9), address(plt), amt, _one(_leg(address(w9), address(plt), address(curve)))));
        assertEq(out, expected);
        assertEq(plt.balanceOf(trader), expected);
        assertEq(w9.balanceOf(address(collector)) - c0, fee, "OMEGA fee in WETH");
        _clean();
    }

    function test_buy_nativeEth() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(plt), 0.02 ether, _one(_leg(address(w9), address(plt), address(curve))));
        vm.prank(trader);
        (uint256 out,) = uni.swap{value: 0.02 ether}(q, "");
        assertGt(out, 0);
        _clean();
    }

    function test_sell_outputFee_inWeth() public {
        _swap(_q(address(w9), address(plt), 0.05 ether, _one(_leg(address(w9), address(plt), address(curve)))));
        uint256 tokens = plt.balanceOf(trader);
        uint256 gross = curve.quoteSell(tokens);
        uint256 w0 = w9.balanceOf(trader);
        (uint256 out,) = _swap(_q(address(plt), address(w9), tokens, _one(_leg(address(plt), address(w9), address(curve)))));
        assertEq(out, gross - gross * uint256(STD_BPS) / 10_000);
        assertEq(w9.balanceOf(trader) - w0, out);
        _clean();
    }

    function test_usdgPairedCurve_buyAndSell() public {
        (uint256 out,) = _swap(_q(address(usdg), address(plu), 100e6, _one(_leg(address(usdg), address(plu), address(curveU)))));
        assertGt(out, 0);
        (uint256 back,) = _swap(_q(address(plu), address(usdg), out, _one(_leg(address(plu), address(usdg), address(curveU)))));
        assertGt(back, 0);
        assertLt(back, 100e6);
        _clean();
    }

    function test_twoLegs_curveThenV3_middleFee() public {
        // PLT -> (curve) -> WETH -> (v3) -> MEME, OMEGA fee in WETH in the middle
        _swap(_q(address(w9), address(plt), 0.05 ether, _one(_leg(address(w9), address(plt), address(curve)))));
        uint256 tokens = plt.balanceOf(trader);
        U.Leg[] memory legs = _two(_leg(address(plt), address(w9), address(curve)), _v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme)));
        (uint256 out,) = _swap(_q(address(plt), address(meme), tokens, legs));
        assertGt(out, 0);
        _clean();
    }

    function test_snipeTax_blocksBuys_notSells() public {
        _swap(_q(address(w9), address(plt), 0.05 ether, _one(_leg(address(w9), address(plt), address(curve)))));
        curve.set(0, 9_900, false, 0);
        U.UniversalSwapQuote memory q = _q(address(w9), address(plt), 0.01 ether, _one(_leg(address(w9), address(plt), address(curve))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.SnipeTaxActive.selector, uint256(9_900)));
        uni.swap(q, "");
        uint256 tokens = plt.balanceOf(trader);
        (uint256 out,) = _swap(_q(address(plt), address(w9), tokens, _one(_leg(address(plt), address(w9), address(curve)))));
        assertGt(out, 0);
    }

    function test_creatorTax_isPriced() public {
        curve.set(1_000, 0, false, 0);
        uint256 amt = 0.01 ether;
        (uint256 expected,) = curve.quoteBuy(amt - amt * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(_q(address(w9), address(plt), amt, _one(_leg(address(w9), address(plt), address(curve)))));
        assertEq(out, expected);
    }

    function test_partialFill_reverts() public {
        // 5 ETH more than sells the curve out: Pons would refund the rest; the venue refuses instead.
        U.UniversalSwapQuote memory q = _q(address(w9), address(plt), 20 ether, _one(_leg(address(w9), address(plt), address(curve))));
        vm.prank(trader);
        vm.expectRevert();
        uni.swap(q, "");
    }

    function test_sellShortPull_reverts() public {
        _swap(_q(address(w9), address(plt), 0.05 ether, _one(_leg(address(w9), address(plt), address(curve)))));
        curve.set(0, 0, false, 1);
        uint256 tokens = plt.balanceOf(trader);
        U.UniversalSwapQuote memory q = _q(address(plt), address(w9), tokens, _one(_leg(address(plt), address(w9), address(curve))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.PartialFill.selector, uint256(1)));
        uni.swap(q, "");
    }

    function test_wrongCurve_graduated_notLaunched_refused() public {
        // wrong curve for the token
        U.UniversalSwapQuote memory q = _q(address(w9), address(plt), 0.01 ether, _one(_leg(address(w9), address(plt), address(curveU))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.WrongCurve.selector, address(curve), address(curveU)));
        uni.swap(q, "");
        // pair mismatch (USDG into an ETH curve)
        q = _q(address(usdg), address(plt), 10e6, _one(_leg(address(usdg), address(plt), address(curve))));
        vm.prank(trader);
        vm.expectRevert(OmegaPonsV2Venue.PairMismatch.selector);
        uni.swap(q, "");
        // ready to graduate
        curve.set(0, 0, true, 0);
        q = _q(address(w9), address(plt), 0.01 ether, _one(_leg(address(w9), address(plt), address(curve))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.NotOnCurve.selector, address(plt)));
        uni.swap(q, "");
        // phase moved on (swept / pool live)
        curve.set(0, 0, false, 0);
        pons.setPhase(address(plt), 2);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.NotOnCurve.selector, address(plt)));
        uni.swap(q, "");
        // token that Pons never launched
        q = _q(address(w9), address(meme), 0.01 ether, _one(_leg(address(w9), address(meme), address(curve))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.NotOnCurve.selector, address(w9)));
        uni.swap(q, "");
    }

    function test_onlyAdapter_and_noStrayEth() public {
        vm.prank(trader);
        vm.expectRevert(OmegaPonsV2Venue.NotAdapter.selector);
        pv.swapExactIn(address(w9), address(plt), 1, abi.encode(address(curve)));
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(pv).call{value: 1}("");
        assertFalse(ok);
    }

    function testFuzz_roundTrip_neverProfits(uint96 rawAmt) public {
        uint256 amt = bound(uint256(rawAmt), 1e12, 2 ether);
        (uint256 got,) = _swap(_q(address(w9), address(plt), amt, _one(_leg(address(w9), address(plt), address(curve)))));
        (uint256 back,) = _swap(_q(address(plt), address(w9), got, _one(_leg(address(plt), address(w9), address(curve)))));
        assertLt(back, amt);
        _clean();
    }
}
