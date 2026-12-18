// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {UniversalFixture} from "./UniversalFixture.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {IERC20Like} from "../../src/economics/interfaces/IERC20Like.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockSwapVenue, MaliciousSwapVenue} from "./mocks/UniversalMocks.sol";

/// transferFrom does not consume the allowance (a forgotten approval reset would stay visible).
contract NoDecrementToken_TESTONLY is MockERC20 {
    constructor() MockERC20("no-decrement (test)", "NDEC", 18) {}

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        _transfer(from, to, amount);
        return true;
    }
}

/// Sends its ETH to `to` on creation (SELFDESTRUCT still moves the balance after EIP-6780).
contract ForceEth_TESTONLY {
    constructor(address to) payable {
        selfdestruct(payable(to));
    }
}

/// An allowlisted venue that swaps honestly but also pushes something extra into the adapter: a token of an earlier
/// leg, or ETH by force. The adapter must refuse to end a swap holding anything it did not hold before.
contract DonatingVenue_TESTONLY is MockSwapVenue {
    address public donateToken;
    uint256 public donateAmount;
    uint256 public forceEth;

    function setDonation(address token, uint256 amount, uint256 eth) external {
        (donateToken, donateAmount, forceEth) = (token, amount, eth);
    }

    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata d)
        external
        override
        returns (uint256 out)
    {
        out = this.quote(tokenIn, tokenOut, amountIn);
        require(IERC20Like(tokenIn).transferFrom(msg.sender, address(this), amountIn), "STF");
        reserve[tokenIn][tokenOut] += amountIn;
        reserve[tokenOut][tokenIn] -= out;
        require(IERC20Like(tokenOut).transfer(msg.sender, out), "ST");
        if (donateAmount != 0) require(IERC20Like(donateToken).transfer(msg.sender, donateAmount), "donate");
        if (forceEth != 0) new ForceEth_TESTONLY{value: forceEth}(msg.sender);
        d;
    }

    receive() external payable {}
}

/// Pre-audit hardening: kills the Gambit mutants of
/// OmegaUniversalSwapAdapter that survived the original suite, and covers multi-hop v4 / 4-hop v2 routes.
contract OmegaUniversalSwapAdapterHardeningTest is UniversalFixture {
    event VenueEnabled(address indexed venue, uint8 indexed kind);

    // ------------------------------------------------------------------ construction / allowlist views

    function test_constructor_rejectsZeroAddresses() public {
        address[] memory none = new address[](0);
        IOmegaFeeConfig fc = IOmegaFeeConfig(address(feeCfg));
        vm.expectRevert();
        new U(admin, FeeCollector(payable(address(0))), fc, UNI_SWAP, address(w9), none, VENUE_DELAY);
        vm.expectRevert(abi.encodeWithSignature("ZeroAddress()"));
        new U(admin, collector, IOmegaFeeConfig(address(0)), UNI_SWAP, address(w9), none, VENUE_DELAY);
        vm.expectRevert(abi.encodeWithSignature("ZeroAddress()"));
        new U(admin, collector, fc, UNI_SWAP, address(0), none, VENUE_DELAY);
    }

    function test_enableVenue_emitsTheProposedKind() public {
        MockSwapVenue v = new MockSwapVenue();
        uint8 kind = uni.KIND_V2();
        vm.prank(admin);
        uni.proposeVenue(address(v), kind);
        vm.warp(block.timestamp + VENUE_DELAY);
        vm.expectEmit(true, true, false, false, address(uni));
        emit VenueEnabled(address(v), kind);
        uni.enableVenue(address(v));
        assertTrue(uni.isVenue(address(v), kind));
    }

    function test_disableVenue_clearsKind() public {
        vm.prank(venueGuardian);
        uni.disableVenue(address(venue));
        assertFalse(uni.venueEnabled(address(venue)));
        assertEq(uni.venueKindPlusOne(address(venue)), 0);
        assertEq(uni.venueEta(address(venue)), 0);
    }

    function test_feeSideFor_middle_andNone() public {
        (U.FeeSide side, address ft) = uni.feeSideFor(address(meme), address(w9), address(meme2));
        assertEq(uint8(side), uint8(U.FeeSide.Middle));
        assertEq(ft, address(w9));
        vm.expectRevert(U.NoFeeAssetOnRoute.selector);
        uni.feeSideFor(address(meme), address(0), address(meme2));
        vm.expectRevert(U.NoFeeAssetOnRoute.selector);
        uni.feeSideFor(address(meme), address(meme2), address(fot));
    }

    // ------------------------------------------------------------------ routes

    /// Two hops inside one v4 leg: WETH -(ETH/MEME)-> MEME -(USDC/MEME)-> USDC.
    function test_v4_twoHopLeg() public {
        IV4PoolManagerSwap.PoolKey memory k1 = _key(address(0), address(meme), address(0));
        IV4PoolManagerSwap.PoolKey memory k2 = _key(address(usdc), address(meme), address(0));
        bool z2 = address(meme) < address(usdc);
        U.V4Hop[] memory hops = new U.V4Hop[](2);
        hops[0] = U.V4Hop({key: k1, zeroForOne: true});
        hops[1] = U.V4Hop({key: k2, zeroForOne: z2});
        uint256 amt = 1e18;
        uint256 net = amt - amt * uint256(STD_BPS) / 10_000;
        uint256 mid = pm.quote(k1, true, net);
        uint256 expected = pm.quote(k2, z2, mid);
        U.UniversalSwapQuote memory q = _q(address(w9), address(usdc), amt, _one(_v4Leg(hops, address(w9), address(usdc))));
        uint256 u0 = usdc.balanceOf(trader);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        assertEq(usdc.balanceOf(trader) - u0, expected);
        _assertAdapterClean();
    }

    /// The longest v2 path (MAX_HOPS = 4 pairs, 5 tokens) is accepted; one more is refused.
    function test_v2_fourHopPath_accepted_fiveRefused() public {
        _seedV2(address(meme2), address(usdg), 1_000_000e9, 1_000_000e6);
        _seedV2(address(usdg), address(usdc), 1_000_000e6, 1_000_000e6);
        address[] memory path = new address[](5);
        (path[0], path[1], path[2], path[3], path[4]) = (address(w9), address(meme), address(meme2), address(usdg), address(usdc));
        uint256 amt = 1e17;
        uint256 expected = _v2Quote(path, amt - amt * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(_q(address(w9), address(usdc), amt, _one(_v2Leg(path))));
        assertEq(out, expected);
        _assertAdapterClean();

        _seedV2(address(usdc), address(fot), 1_000_000e6, 1_000_000e18);
        address[] memory p6 = new address[](6);
        (p6[0], p6[1], p6[2], p6[3], p6[4], p6[5]) =
            (address(w9), address(meme), address(meme2), address(usdg), address(usdc), address(fot));
        U.UniversalSwapQuote memory q = _q(address(w9), address(fot), amt, _one(_v2Leg(p6)));
        vm.prank(trader);
        vm.expectRevert(U.InvalidPath.selector);
        uni.swap(q, "");
    }

    // ------------------------------------------------------------------ accounting edges

    /// Tokens already sitting in the adapter are neither used nor counted as the user's input.
    function test_strayInputInAdapter_untouched() public {
        _fund(address(w9), address(uni), 3e18);
        uint256 amt = 1e18;
        uint256 expected = venue.quote(address(w9), address(meme), amt - amt * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(_q(address(w9), address(meme), amt, _one(_venueLeg(address(venue), address(w9), address(meme)))));
        assertEq(out, expected);
        assertEq(w9.balanceOf(address(uni)), 3e18, "stray WETH untouched");
    }

    /// A venue that takes less than it was given: refused as a leg input mismatch.
    function test_venuePullsLess_legInputMismatch() public {
        badVenue.setMode(MaliciousSwapVenue.Mode.PullLess);
        uint256 amt = 1e18;
        uint256 net = amt - amt * uint256(STD_BPS) / 10_000;
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), amt, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.LegInputMismatch.selector, net, net / 2));
        uni.swap(q, "");
    }

    /// An exact approval is reset even when the venue does not consume the allowance.
    function test_v3_allowanceReset_whenRouterLeavesIt() public {
        NoDecrementToken_TESTONLY t = new NoDecrementToken_TESTONLY();
        _seedV3(address(t), address(w9), 1_000_000e18, 100e18);
        t.mint(trader, 1e24);
        vm.prank(trader);
        t.approve(address(uni), type(uint256).max);
        (uint256 out,) = _swap(_q(address(t), address(w9), 1e18, _one(_v3Leg(_path2(address(t), address(w9)), address(t), address(w9)))));
        assertGt(out, 0);
        assertEq(t.allowance(address(uni), address(v3)), 0, "no allowance left to the router");
        assertEq(t.balanceOf(address(uni)), 0);
    }

    function _donatingRoute(DonatingVenue_TESTONLY dv) internal returns (U.UniversalSwapQuote memory) {
        _seedVenue(MockSwapVenue(address(dv)), address(w9), address(meme2), 100e18, 1_000_000e9);
        _enable(address(dv), uni.KIND_VENUE());
        // MEME -(venue)-> WETH -(donating venue)-> MEME2, fee in WETH in the middle
        U.Leg[] memory legs = _two(
            _venueLeg(address(venue), address(meme), address(w9)), _venueLeg(address(dv), address(w9), address(meme2))
        );
        return _q(address(meme), address(meme2), 10_000e18, legs);
    }

    /// Leg 2 pushes some of the route's INPUT token back into the adapter: the end-of-swap balance check refuses it.
    function test_laterLegDonatesInputToken_refused() public {
        DonatingVenue_TESTONLY dv = new DonatingVenue_TESTONLY();
        meme.mint(address(dv), 5e18);
        dv.setDonation(address(meme), 5e18, 0);
        U.UniversalSwapQuote memory q = _donatingRoute(dv);
        uint256 before = meme.balanceOf(address(uni));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.AdapterBalanceChanged.selector, address(meme), before, before + 5e18));
        uni.swap(q, "");
    }

    /// A venue forces ETH into the adapter (SELFDESTRUCT bypasses receive): the end-of-swap balance check refuses it.
    function test_venueForcesEth_refused() public {
        DonatingVenue_TESTONLY dv = new DonatingVenue_TESTONLY();
        vm.deal(address(dv), 1 ether);
        dv.setDonation(address(0), 0, 1 wei);
        U.UniversalSwapQuote memory q = _donatingRoute(dv);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.AdapterBalanceChanged.selector, address(0), 0, 1));
        uni.swap(q, "");
    }
    /// Middle-token (WETH) already in the adapter before a two-leg route: neither used nor a reason to refuse.
    function test_strayMiddleTokenInAdapter_untouched() public {
        DonatingVenue_TESTONLY dv = new DonatingVenue_TESTONLY();
        U.UniversalSwapQuote memory q = _donatingRoute(dv);
        _fund(address(w9), address(uni), 2e18);
        uint256 m2 = meme2.balanceOf(trader);
        (uint256 out,) = _swap(q);
        assertGt(out, 0);
        assertEq(meme2.balanceOf(trader) - m2, out);
        assertEq(w9.balanceOf(address(uni)), 2e18, "stray WETH untouched");
    }

    /// Leg 2 pushes extra MIDDLE token (WETH) back into the adapter: refused already by the per-leg input accounting (the
    /// leg looks as if it consumed less than its input); `_checkClean` re-checks the same balance as defence in depth.
    function test_laterLegDonatesMiddleToken_refused() public {
        DonatingVenue_TESTONLY dv = new DonatingVenue_TESTONLY();
        _fund(address(w9), address(dv), 1e15);
        dv.setDonation(address(w9), 1e15, 0);
        U.UniversalSwapQuote memory q = _donatingRoute(dv);
        vm.prank(trader);
        vm.expectRevert();
        uni.swap(q, "");
        // the exact refusal: consumed = input - donation
        vm.prank(trader);
        try uni.swap(q, "") {
            fail();
        } catch (bytes memory err) {
            assertEq(bytes4(err), U.LegInputMismatch.selector);
        }
    }
    function test_constructor_rejectsBadStableSet() public {
        address[] memory s = new address[](2);
        (s[0], s[1]) = (address(usdc), address(usdc));
        vm.expectRevert(U.InvalidTokens.selector);
        new U(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI_SWAP, address(w9), s, VENUE_DELAY);
        s[1] = address(0);
        vm.expectRevert(U.InvalidTokens.selector);
        new U(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI_SWAP, address(w9), s, VENUE_DELAY);
    }

    function test_cancelVenueProposal_nothingProposed() public {
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotProposed.selector, address(0xBEEF)));
        uni.cancelVenueProposal(address(0xBEEF));
    }

    function test_cancelNonce_twice_reverts() public {
        vm.startPrank(trader);
        uni.cancelNonce(7);
        vm.expectRevert(abi.encodeWithSelector(U.NonceAlreadyUsed.selector, trader, 7));
        uni.cancelNonce(7);
        vm.stopPrank();
    }

    function test_swap_zeroAmount_andZeroMiddleToken() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 0, _one(_venueLeg(address(venue), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.ZeroAmount.selector);
        uni.swap(q, "");
        // route continuity holds through a zero middle token; the per-leg check refuses it (a same-token leg cannot
        // pass the route checks at all: tokenIn != tokenOut and mid differs from both)
        q = _q(
            address(w9),
            address(meme),
            1e18,
            _two(_venueLeg(address(venue), address(w9), address(0)), _venueLeg(address(venue), address(0), address(meme)))
        );
        vm.prank(trader);
        vm.expectRevert(U.InvalidTokens.selector);
        uni.swap(q, "");
    }

    /// A relayed quote with a signature that recovers to address(0) is refused (not treated as "anyone").
    function test_relayedSwap_zeroSignerRefused() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_venueLeg(address(venue), address(w9), address(meme))));
        bytes memory sig = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(1)), uint8(27));
        vm.prank(makeAddr("relayer"));
        vm.expectRevert(U.BadSignature.selector);
        uni.swap(q, sig);
    }
}
