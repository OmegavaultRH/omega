// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {UniversalSwapForkLaunchpadsTest, IPonsCurveView} from "../../fork/UniversalSwapForkLaunchpads.t.sol";
import {IERC20U} from "../../fork/UniversalSwapFork.t.sol";
import {OmegaUniversalSwapAdapter as U} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaPonsV2Venue} from "../../../src/dex/venues/OmegaPonsV2Venue.sol";

/// @notice Red team 2 (2026-12-15), Pons v2 curve edge cases against the REAL Pons v2 factory/curve on a fork of 4663.
///         Opt-in: OMEGA_FORK=1 OMEGA_FORK_RPC=http://127.0.0.1:<anvil fork port> forge test --match-contract RT2DexFork
contract RT2DexForkTest is UniversalSwapForkLaunchpadsTest {
    /// RT2-X-01: a buy larger than what is left on the curve. Pons partially fills and refunds the rest (and the
    /// curve may become ready to graduate); the venue must revert instead so exact-input accounting holds and nothing
    /// (WETH, ETH, launch token, allowance) is left in the adapter or the venue.
    function test_fork_RT2_ponsV2_buyPastGraduation_revertsNothingMoves() public onlyFork {
        (uint256 qr,) = IPonsCurveView(ponsV2Curve).getReserves();
        vm.deal(user, 1_000_000 ether);
        vm.prank(user);
        IERC20U(WETH).deposit{value: 500_000 ether}();
        uint256 userWeth = _bal(WETH, user);
        uint256 amountIn = 400_000 ether; // far more than any curve's graduation threshold
        assertGt(amountIn, qr);
        U.UniversalSwapQuote memory q = _q(WETH, ponsV2Token, amountIn, _one(_legCurve(WETH, ponsV2Token)), 1);
        vm.prank(user);
        (bool ok, bytes memory ret) = address(uni).call(abi.encodeCall(U.swap, (q, "")));
        assertFalse(ok, "oversized curve buy must not execute");
        bytes4 sel = bytes4(ret);
        assertTrue(sel == OmegaPonsV2Venue.PartialFill.selector || sel == OmegaPonsV2Venue.NotOnCurve.selector, "PartialFill / NotOnCurve");
        assertEq(_bal(WETH, user), userWeth, "user WETH untouched");
        _cleanExtra(ponsV2Token);
    }

    /// RT2-X-02: once a curve reports readyToGraduate (simulated: the real curve's view is mocked on the fork), the venue
    /// refuses both directions, so a quote signed before graduation cannot execute against a closing curve.
    function test_fork_RT2_ponsV2_readyToGraduate_refusesBothSides() public onlyFork {
        vm.mockCall(ponsV2Curve, abi.encodeWithSignature("readyToGraduate()"), abi.encode(true));
        U.UniversalSwapQuote memory q = _q(WETH, ponsV2Token, 0.001 ether, _one(_legCurve(WETH, ponsV2Token)), 1);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.NotOnCurve.selector, ponsV2Token));
        uni.swap(q, "");
        vm.clearMockedCalls();
    }

    /// RT2-X-03: a leg naming the curve of ANOTHER launch (or any address) is refused against the real factory record.
    function test_fork_RT2_ponsV2_foreignCurveRefused() public onlyFork {
        U.Leg memory l = _legCurve(WETH, ponsV2Token);
        l.data = abi.encode(address(0xdead));
        U.UniversalSwapQuote memory q = _q(WETH, ponsV2Token, 0.001 ether, _one(l), 1);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.WrongCurve.selector, ponsV2Curve, address(0xdead)));
        uni.swap(q, "");
    }

    /// RT2-X-04: the venue is adapter-only; a direct caller cannot use it (nor its WETH/ETH plumbing) as a free router.
    function test_fork_RT2_ponsV2_directCallerRefused() public onlyFork {
        vm.prank(user);
        vm.expectRevert(OmegaPonsV2Venue.NotAdapter.selector);
        pv.swapExactIn(WETH, ponsV2Token, 1, abi.encode(ponsV2Curve));
        vm.deal(user, 1 ether);
        vm.prank(user);
        (bool ok,) = address(pv).call{value: 1}("");
        assertFalse(ok, "venue refuses stray ETH");
    }

    /// RT2-X-05: a v2 path that cycles through the SAME real pair ([WETH, T, WETH, T]) makes the first hop pay its
    /// output to the pair itself (allowed by UniswapV2Pair), which re-syncs the reserves; the next hop then sees no input
    /// and the real pair reverts. Nothing moves, nothing is left in the adapter, the fee is not taken.
    function test_fork_RT2_v2_samePairCycle_revertsNothingMoves() public onlyFork {
        address[] memory p = new address[](4);
        (p[0], p[1], p[2], p[3]) = (WETH, v2Token, WETH, v2Token);
        U.Leg memory l = U.Leg({kind: uni.KIND_V2(), venue: V2_FACTORY, tokenIn: WETH, tokenOut: v2Token, data: abi.encode(p)});
        U.UniversalSwapQuote memory q = _q(WETH, v2Token, 0.01 ether, _one(l), 1);
        uint256 w0 = _bal(WETH, user);
        uint256 c0 = _bal(WETH, address(collector));
        vm.prank(user);
        (bool ok,) = address(uni).call(abi.encodeCall(U.swap, (q, "")));
        assertFalse(ok, "same-pair cycle must not execute");
        assertEq(_bal(WETH, user), w0);
        assertEq(_bal(WETH, address(collector)), c0);
        _cleanExtra(v2Token);
    }
}
