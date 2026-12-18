// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {UniversalFixture} from "./UniversalFixture.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../src/dex/OmegaSwapRouter.sol";
import {OmegaPonsV2Venue} from "../../src/dex/venues/OmegaPonsV2Venue.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockSwapVenue} from "./mocks/UniversalMocks.sol";

/// @notice A recipient that refuses ETH (for swapToEth).
contract NoEth_TESTONLY {
    receive() external payable {
        revert("no eth");
    }
}

/// @notice OmegaSwapRouter on the real economics contracts (FeeCollector -> RevenueRouter 40/50/10) and the same mock
///         venues as OmegaUniversalSwapAdapter's tests. Default sr: SINK mode into a real OmegaFeeSink.
contract OmegaSwapRouterTest is UniversalFixture {
    bytes32 internal constant SINK_PID = keccak256("omega.product.payments.fees.local");
    bytes32 internal constant ROUTER_PID = keccak256("omega.product.dex.swap.sr.local");

    R internal sr;
    OmegaFeeSink internal sink;
    address[] internal stablesR;

    function setUp() public override {
        super.setUp();
        sink = new OmegaFeeSink(collector, SINK_PID);
        vm.prank(admin);
        collector.registerProduct(SINK_PID, address(sink), keccak256("payments sink (local)"));
        stablesR.push(address(usdc));
        stablesR.push(address(usdg));
        sr = _deploy(bytes32(0), address(sink), address(0));
        vm.startPrank(admin);
        sr.grantRole(sr.VENUE_MANAGER_ROLE(), admin);
        sr.grantRole(sr.VENUE_GUARDIAN_ROLE(), venueGuardian);
        vm.stopPrank();
        _approveAll(address(sr));
    }

    function _venues() internal view returns (address[] memory v, uint8[] memory k) {
        v = new address[](5);
        k = new uint8[](5);
        (v[0], k[0]) = (address(v3), 0);
        (v[1], k[1]) = (address(pm), 1);
        (v[2], k[2]) = (address(venue), 2);
        (v[3], k[3]) = (hookOk, 3);
        (v[4], k[4]) = (address(v2), 4);
    }

    function _deploy(bytes32 pid, address feeSink, address ponsFactory) internal returns (R r) {
        (address[] memory v, uint8[] memory k) = _venues();
        r = new R(admin, collector, IOmegaFeeConfig(address(feeCfg)), pid, feeSink, address(w9), stablesR, 2 days, v, k, ponsFactory);
    }

    function _approveAll(address spender) internal {
        vm.startPrank(trader);
        w9.approve(spender, type(uint256).max);
        usdc.approve(spender, type(uint256).max);
        usdg.approve(spender, type(uint256).max);
        meme.approve(spender, type(uint256).max);
        meme2.approve(spender, type(uint256).max);
        fot.approve(spender, type(uint256).max);
        vm.stopPrank();
    }

    /// Quote for `r` (fee token and rate as the sr derives them), minOut 1.
    function _rq(R r, address tokenIn, address tokenOut, uint256 amountIn, U.Leg[] memory legs)
        internal
        returns (U.UniversalSwapQuote memory q)
    {
        q.user = trader;
        q.tokenIn = tokenIn;
        q.tokenOut = tokenOut;
        q.amountIn = amountIn;
        q.legs = legs;
        address mid = legs.length == 2 ? legs[0].tokenOut : address(0);
        (, q.feeToken) = r.feeSideFor(tokenIn, mid, tokenOut);
        q.feeBps = r.currentFeeBps(tokenIn, tokenOut);
        q.minAmountOut = 1;
        q.recipient = trader;
        q.nonce = ++nonceCounter;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function _rswap(U.UniversalSwapQuote memory q) internal returns (uint256 out, bytes32 rid) {
        vm.prank(q.user);
        (out, rid) = sr.swap(q, "");
    }

    function _clean(R r) internal view {
        address[7] memory t = [address(w9), address(usdc), address(usdg), address(meme), address(meme2), address(fot), address(honey)];
        for (uint256 i = 0; i < t.length; ++i) {
            assertEq(MockERC20(t[i]).balanceOf(address(r)), 0, "sr holds a token");
            assertEq(MockERC20(t[i]).allowance(address(r), address(v3)), 0, "allowance v3");
            assertEq(MockERC20(t[i]).allowance(address(r), address(venue)), 0, "allowance venue");
            assertEq(MockERC20(t[i]).allowance(address(r), address(collector)), 0, "allowance collector");
        }
        assertEq(address(r).balance, 0, "sr holds ETH");
    }

    // ---------------------------------------------------------------- construction: venues on at deployment

    function test_initialVenues_enabledAtDeployment_noWait() public view {
        assertTrue(sr.isVenue(address(v3), 0));
        assertTrue(sr.isVenue(address(pm), 1));
        assertTrue(sr.isVenue(address(venue), 2));
        assertTrue(sr.isVenue(hookOk, 3));
        assertTrue(sr.isVenue(address(v2), 4));
        assertFalse(sr.isVenue(address(v3), 1), "kind is bound");
        assertFalse(sr.isVenue(address(badVenue), 2), "not in the list");
        assertEq(sr.venueEta(address(v3)), 0);
        assertEq(sr.FEE_SINK(), address(sink));
        assertEq(sr.FEE_PRODUCT(), SINK_PID);
        assertEq(sr.PRODUCT_ID(), bytes32(0));
        assertEq(sr.PONS_V2_VENUE(), address(0));
    }

    function test_constructor_emitsVenueEnabled() public {
        vm.recordLogs();
        R r = _deploy(bytes32(0), address(sink), address(0));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(r) && logs[i].topics[0] == R.VenueEnabled.selector) ++n;
        }
        assertEq(n, 5);
    }

    function test_constructor_guards() public {
        (address[] memory v, uint8[] memory k) = _venues();
        IOmegaFeeConfig fc = IOmegaFeeConfig(address(feeCfg));
        // exactly one fee destination
        vm.expectRevert(R.BadFeeDestination.selector);
        new R(admin, collector, fc, bytes32(0), address(0), address(w9), stablesR, 2 days, v, k, address(0));
        vm.expectRevert(R.BadFeeDestination.selector);
        new R(admin, collector, fc, ROUTER_PID, address(sink), address(w9), stablesR, 2 days, v, k, address(0));
        // sink of another collector / sink not registered as its product's adapter
        OmegaFeeSink loose = new OmegaFeeSink(collector, keccak256("unregistered"));
        vm.expectRevert(R.BadFeeDestination.selector);
        new R(admin, collector, fc, bytes32(0), address(loose), address(w9), stablesR, 2 days, v, k, address(0));
        OmegaFeeSink other = new OmegaFeeSink(FeeCollector(payable(address(0xBEEF))), SINK_PID);
        vm.expectRevert(R.BadFeeDestination.selector);
        new R(admin, collector, fc, bytes32(0), address(other), address(w9), stablesR, 2 days, v, k, address(0));
        // delay floor
        vm.expectRevert(abi.encodeWithSelector(U.VenueDelayTooShort.selector, uint64(1 days)));
        new R(admin, collector, fc, bytes32(0), address(sink), address(w9), stablesR, 1 days, v, k, address(0));
        // venue list
        uint8[] memory shortK = new uint8[](4);
        vm.expectRevert(R.BadInitialVenues.selector);
        new R(admin, collector, fc, bytes32(0), address(sink), address(w9), stablesR, 2 days, v, shortK, address(0));
        k[0] = 5;
        vm.expectRevert(abi.encodeWithSelector(U.BadKind.selector, uint8(5)));
        new R(admin, collector, fc, bytes32(0), address(sink), address(w9), stablesR, 2 days, v, k, address(0));
        k[0] = 0;
        v[1] = address(v3);
        vm.expectRevert(abi.encodeWithSelector(U.VenueAlreadyEnabled.selector, address(v3)));
        new R(admin, collector, fc, bytes32(0), address(sink), address(w9), stablesR, 2 days, v, k, address(0));
        v[1] = makeAddr("eoa-venue");
        vm.expectRevert(bytes4(keccak256("ZeroAddress()")));
        new R(admin, collector, fc, bytes32(0), address(sink), address(w9), stablesR, 2 days, v, k, address(0));
        // no admin
        (v, k) = _venues();
        vm.expectRevert(bytes4(keccak256("ZeroAddress()")));
        new R(address(0), collector, fc, bytes32(0), address(sink), address(w9), stablesR, 2 days, v, k, address(0));
    }

    function test_ponsVenue_createdForThisRouter_andEnabled() public {
        address factory = address(new MockERC20("pons factory stand-in", "PF", 18));
        R r = _deploy(bytes32(0), address(sink), factory);
        address pv = r.PONS_V2_VENUE();
        assertTrue(pv != address(0));
        assertTrue(r.isVenue(pv, 2));
        assertEq(OmegaPonsV2Venue(payable(pv)).adapter(), address(r), "venue answers only this sr");
    }

    // ---------------------------------------------------------------- later additions: timelocked

    function test_laterVenue_waitsTwoDays_removalImmediate() public {
        MockSwapVenue nv = new MockSwapVenue();
        vm.prank(stranger);
        vm.expectRevert();
        sr.proposeVenue(address(nv), 2);
        vm.prank(admin);
        sr.proposeVenue(address(nv), 2);
        uint64 eta = sr.venueEta(address(nv));
        assertEq(eta, block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(U.VenueTimelocked.selector, address(nv), eta));
        sr.enableVenue(address(nv));
        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(U.VenueTimelocked.selector, address(nv), eta));
        sr.enableVenue(address(nv));
        vm.warp(eta);
        vm.prank(stranger); // anyone finishes it
        sr.enableVenue(address(nv));
        assertTrue(sr.isVenue(address(nv), 2));
        // the guardian removes at once (and re-adding waits again)
        vm.prank(venueGuardian);
        sr.disableVenue(address(v3));
        assertFalse(sr.isVenue(address(v3), 0));
        vm.prank(admin);
        sr.proposeVenue(address(v3), 0);
        vm.expectRevert();
        sr.enableVenue(address(v3));
        // disabling also cancels a pending proposal
        vm.prank(venueGuardian);
        sr.disableVenue(address(v3));
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotProposed.selector, address(v3)));
        sr.enableVenue(address(v3));
        vm.prank(stranger);
        vm.expectRevert();
        sr.disableVenue(address(v2));
    }

    function test_alreadyEnabled_cannotBeReproposed() public {
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(U.VenueAlreadyEnabled.selector, address(v3)));
        sr.proposeVenue(address(v3), 0);
    }

    // ---------------------------------------------------------------- SINK mode: exact fee, flush, 40/50/10

    function test_inputFee_v3_exactToSink_thenFlushTo404010() public {
        uint256 amt = 1e18;
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), amt, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        uint256 fee = amt * STD_BPS / 10_000;
        uint256 expectOut = v3.quotePath(_path2(address(w9), address(meme)), amt - fee);
        uint256 m0 = _bal(address(meme), trader);
        uint256 c0 = _bal(address(w9), address(collector));
        vm.recordLogs();
        (uint256 out,) = _rswap(q);
        assertEq(out, expectOut);
        assertEq(_bal(address(meme), trader) - m0, expectOut);
        assertEq(_bal(address(w9), address(sink)), fee, "exact fee in the sink");
        assertEq(_bal(address(w9), address(collector)), c0, "nothing in the collector before flush");
        // the per-swap event carries the fee
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(sr) && logs[i].topics[0] == U.UniversalSwapExecuted.selector) {
                (,,, address ft, uint256 fa, uint256 ao,) = abi.decode(logs[i].data, (address, address, uint256, address, uint256, uint256, address));
                assertEq(ft, address(w9));
                assertEq(fa, fee);
                assertEq(ao, expectOut);
                seen = true;
            }
        }
        assertTrue(seen, "UniversalSwapExecuted");
        _clean(sr);

        // anyone flushes: one receipt under the sink's product, then the real RevenueRouter splits 40/50/10
        vm.prank(stranger);
        bytes32 key = sink.flush(address(w9));
        FeeCollector.Receipt memory rc = collector.getReceipt(key);
        assertEq(rc.amount, fee);
        assertEq(rc.productId, SINK_PID);
        assertEq(_bal(address(w9), address(collector)) - c0, fee);
        _settleAndCheckSplit(address(w9), key, fee);
    }

    function _settleAndCheckSplit(address asset, bytes32 key, uint256 amount) internal {
        vm.warp(block.timestamp + SETTLEMENT_DELAY + 1);
        uint256 b0 = _bal(asset, address(reserve));
        uint256 r0 = _bal(asset, address(distributor));
        uint256 t0 = _bal(asset, address(team));
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = key;
        router.settle(asset, keys);
        assertEq(_bal(asset, address(reserve)) - b0, amount * 4000 / 10_000, "40% buyback");
        assertEq(_bal(asset, address(distributor)) - r0, amount * 5000 / 10_000, "50% rewards");
        assertEq(_bal(asset, address(team)) - t0, amount * 1000 / 10_000, "10% team");
    }

    function test_outputFee_memeToWeth() public {
        uint256 amt = 10_000e18;
        U.UniversalSwapQuote memory q = _rq(sr, address(meme), address(w9), amt, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        uint256 gross = v3.quotePath(_path2(address(meme), address(w9)), amt);
        uint256 fee = gross * STD_BPS / 10_000;
        uint256 w0 = _bal(address(w9), trader);
        (uint256 out,) = _rswap(q);
        assertEq(out, gross - fee);
        assertEq(_bal(address(w9), trader) - w0, gross - fee);
        assertEq(_bal(address(w9), address(sink)), fee);
        _clean(sr);
    }

    function test_middleFee_twoLegs() public {
        uint256 amt = 5_000e18;
        U.UniversalSwapQuote memory q = _rq(
            sr,
            address(meme),
            address(meme2),
            amt,
            _two(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9)), _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2)))
        );
        uint256 midGross = v3.quotePath(_path2(address(meme), address(w9)), amt);
        uint256 fee = midGross * STD_BPS / 10_000;
        _rswap(q);
        assertEq(_bal(address(w9), address(sink)), fee);
        _clean(sr);
    }

    function test_v4_v2_venue_legs_allPayExactFee() public {
        uint256 amt = 1e18;
        uint256 fee = amt * STD_BPS / 10_000;
        // v4 native pool (WETH in, unwrapped at the boundary)
        _rswap(_rq(sr, address(w9), address(meme), amt, _one(_v4Leg(_hop(_key(address(0), address(meme), address(0)), true), address(w9), address(meme)))));
        assertEq(_bal(address(w9), address(sink)), fee, "v4");
        // v4 pool with the allowlisted hook
        _rswap(_rq(sr, address(w9), address(meme2), amt, _one(_v4Leg(_hop(_key(address(0), address(meme2), hookOk), true), address(w9), address(meme2)))));
        assertEq(_bal(address(w9), address(sink)), 2 * fee, "v4 + hook");
        // v2
        _rswap(_rq(sr, address(w9), address(meme), amt, _one(_v2Leg(_p(address(w9), address(meme))))));
        assertEq(_bal(address(w9), address(sink)), 3 * fee, "v2");
        // extension venue
        _rswap(_rq(sr, address(w9), address(meme), amt, _one(_venueLeg(address(venue), address(w9), address(meme)))));
        assertEq(_bal(address(w9), address(sink)), 4 * fee, "venue");
        _clean(sr);
    }

    function test_notAllowlisted_refused() public {
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, address(badVenue), uint8(2)));
        sr.swap(q, "");
        q = _rq(sr, address(w9), address(meme2), 1e18, _one(_v4Leg(_hop(_key(address(0), address(meme2), hookBad), true), address(w9), address(meme2))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, hookBad, uint8(3)));
        sr.swap(q, "");
    }

    function test_ethIn_toStable() public {
        uint256 amt = 1e18;
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(usdc), amt, _one(_v3Leg(_path2(address(w9), address(usdc)), address(w9), address(usdc))));
        uint256 u0 = _bal(address(usdc), trader);
        vm.prank(trader);
        (uint256 out,) = sr.swap{value: amt}(q, "");
        assertEq(_bal(address(usdc), trader) - u0, out);
        assertEq(_bal(address(w9), address(sink)), amt * STD_BPS / 10_000);
        _clean(sr);
    }

    function test_stablePair_usesStableRate() public {
        assertEq(sr.currentFeeBps(address(usdc), address(usdg)), STABLE_BPS);
        uint256 amt = 1_000e6;
        _rswap(_rq(sr, address(usdc), address(usdg), amt, _one(_v3Leg(_path2(address(usdc), address(usdg)), address(usdc), address(usdg)))));
        assertEq(_bal(address(usdc), address(sink)), amt * STABLE_BPS / 10_000);
    }

    function test_liveRate_quoteBindsIt_andCeiling() public {
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        feeCfg.set(keccak256("SWAP_STANDARD"), 25);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.FeeMismatch.selector, STD_BPS, uint16(25)));
        sr.swap(q, "");
        q.feeBps = 25;
        _rswap(q);
        assertEq(_bal(address(w9), address(sink)), 1e18 * 25 / 10_000);
        feeCfg.set(keccak256("SWAP_STANDARD"), 101);
        vm.expectRevert(abi.encodeWithSelector(U.FeeBpsTooHigh.selector, uint16(101)));
        sr.currentFeeBps(address(w9), address(meme));
    }

    // ---------------------------------------------------------------- the fee must be able to reach the collector

    function test_sinkProductInactive_or_collectorPaused_stopsSwaps() public {
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(admin);
        collector.setProductActive(SINK_PID, false);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SINK_PID, address(sink)));
        sr.swap(q, "");
        vm.prank(admin);
        collector.setProductActive(SINK_PID, true);
        vm.prank(pauser);
        collector.pause();
        vm.prank(trader);
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        sr.swap(q, "");
    }

    function test_sinkRepointed_stopsSwaps() public {
        vm.prank(admin);
        collector.registerProduct(SINK_PID, makeAddr("other"), bytes32(0));
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, SINK_PID, address(sink)));
        sr.swap(q, "");
    }

    function test_recipient_cannotBeTheSink() public {
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        q.recipient = address(sink);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.InvalidRecipient.selector, address(sink)));
        sr.swap(q, "");
    }

    // ---------------------------------------------------------------- COLLECTOR mode

    function test_collectorMode_receiptPerSwap_andRegistrationRequired() public {
        R r = _deploy(ROUTER_PID, address(0), address(0));
        _approveAll(address(r));
        U.UniversalSwapQuote memory q = _rq(r, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, ROUTER_PID, address(r)));
        r.swap(q, "");
        vm.prank(admin);
        collector.registerProduct(ROUTER_PID, address(r), bytes32(0));
        uint256 c0 = _bal(address(w9), address(collector));
        vm.prank(trader);
        (, bytes32 rid) = r.swap(q, "");
        uint256 fee = uint256(1e18) * STD_BPS / 10_000;
        assertEq(_bal(address(w9), address(collector)) - c0, fee);
        FeeCollector.Receipt memory rc = collector.getReceipt(collector.receiptKey(ROUTER_PID, rid));
        assertEq(rc.amount, fee);
        assertEq(_bal(address(w9), address(sink)), 0);
        _clean(r);
    }

    // ---------------------------------------------------------------- native ETH out

    function test_swapToEth_deliversEth_exactFee() public {
        uint256 amt = 10_000e18;
        U.UniversalSwapQuote memory q = _rq(sr, address(meme), address(w9), amt, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        uint256 gross = v3.quotePath(_path2(address(meme), address(w9)), amt);
        uint256 fee = gross * STD_BPS / 10_000;
        q.minAmountOut = gross - fee;
        uint256 e0 = trader.balance;
        uint256 w0 = _bal(address(w9), trader);
        vm.prank(trader);
        (uint256 out,) = sr.swapToEth(q);
        assertEq(out, gross - fee);
        assertEq(trader.balance - e0, gross - fee, "ETH received");
        assertEq(_bal(address(w9), trader), w0, "no WETH delivered");
        assertEq(_bal(address(w9), address(sink)), fee);
        _clean(sr);
    }

    function test_swapToEth_stableIn_feeFromInput() public {
        uint256 amt = 3_000e6;
        U.UniversalSwapQuote memory q = _rq(sr, address(usdc), address(w9), amt, _one(_v3Leg(_path2(address(usdc), address(w9)), address(usdc), address(w9))));
        uint256 e0 = trader.balance;
        vm.prank(trader);
        (uint256 out,) = sr.swapToEth(q);
        assertEq(trader.balance - e0, out);
        assertEq(_bal(address(usdc), address(sink)), amt * STD_BPS / 10_000, "fee in USDC from the input");
        _clean(sr);
    }

    function test_swapToEth_guards() public {
        U.UniversalSwapQuote memory q = _rq(sr, address(meme), address(w9), 1_000e18, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        vm.prank(stranger); // only the user may choose ETH delivery
        vm.expectRevert(U.BadSignature.selector);
        sr.swapToEth(q);
        U.UniversalSwapQuote memory q2 = _rq(sr, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(R.NotWethOutput.selector);
        sr.swapToEth(q2);
        q.minAmountOut = type(uint128).max;
        vm.prank(trader);
        vm.expectRevert();
        sr.swapToEth(q);
        NoEth_TESTONLY no = new NoEth_TESTONLY();
        q.minAmountOut = 1;
        q.recipient = address(no);
        vm.prank(trader);
        vm.expectRevert(R.EthDeliveryFailed.selector);
        sr.swapToEth(q);
    }

    // ---------------------------------------------------------------- signatures are this sr's

    function test_relayedWithSignature_domainIsTheRouter() public {
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        (uint8 v, bytes32 r_, bytes32 s) = vm.sign(traderPk, uni.quoteHash(q)); // the OLD adapter's domain
        vm.prank(stranger);
        vm.expectRevert(U.BadSignature.selector);
        sr.swap(q, abi.encodePacked(r_, s, v));
        (v, r_, s) = vm.sign(traderPk, sr.quoteHash(q));
        vm.prank(stranger);
        sr.swap(q, abi.encodePacked(r_, s, v));
        assertEq(_bal(address(w9), address(sink)), uint256(1e18) * STD_BPS / 10_000);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(U.NonceAlreadyUsed.selector, trader, q.nonce));
        sr.swap(q, abi.encodePacked(r_, s, v));
    }

    function test_maliciousVenue_cannotBeAddedWithoutWait() public {
        vm.prank(admin);
        sr.proposeVenue(address(badVenue), 2);
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, address(badVenue), uint8(2)));
        sr.swap(q, "");
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_inputFee_exact(uint256 amt) public {
        amt = bound(amt, 1e9, 20e18);
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), amt, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        uint256 fee = amt * STD_BPS / 10_000;
        uint256 expectOut = v3.quotePath(_path2(address(w9), address(meme)), amt - fee);
        q.minAmountOut = expectOut;
        uint256 s0 = _bal(address(w9), address(sink));
        uint256 m0 = _bal(address(meme), trader);
        (uint256 out,) = _rswap(q);
        assertEq(_bal(address(w9), address(sink)) - s0, fee);
        assertEq(out, expectOut);
        assertEq(_bal(address(meme), trader) - m0, expectOut);
        _clean(sr);
    }

    function testFuzz_outputFee_toEth_exact(uint256 amt, uint16 bps) public {
        amt = bound(amt, 1e15, 100_000e18);
        bps = uint16(bound(bps, 0, 100));
        feeCfg.set(keccak256("SWAP_STANDARD"), bps);
        U.UniversalSwapQuote memory q = _rq(sr, address(meme), address(w9), amt, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        uint256 gross = v3.quotePath(_path2(address(meme), address(w9)), amt);
        vm.assume(gross > 0);
        uint256 fee = gross * bps / 10_000;
        vm.assume(gross - fee > 0);
        uint256 e0 = trader.balance;
        vm.prank(trader);
        (uint256 out,) = sr.swapToEth(q);
        assertEq(out, gross - fee);
        assertEq(trader.balance - e0, gross - fee);
        assertEq(_bal(address(w9), address(sink)), fee);
        _clean(sr);
    }

    function testFuzz_unlistedVenue_refused(address v, uint8 kind) public {
        kind = uint8(bound(kind, 0, 4));
        vm.assume(kind != 3);
        vm.assume(v != address(v3) && v != address(pm) && v != address(venue) && v != address(v2) && v != hookOk);
        U.Leg memory leg = U.Leg({kind: kind, venue: v, tokenIn: address(w9), tokenOut: address(meme), data: ""});
        U.UniversalSwapQuote memory q = _rq(sr, address(w9), address(meme), 1e18, _one(leg));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, v, kind));
        sr.swap(q, "");
    }

    function testFuzz_onlyManagerProposes_onlyAfterDelay(address who, uint64 wait) public {
        vm.assume(who != admin);
        MockSwapVenue nv = new MockSwapVenue();
        vm.prank(who);
        vm.expectRevert();
        sr.proposeVenue(address(nv), 2);
        vm.prank(admin);
        sr.proposeVenue(address(nv), 2);
        wait = uint64(bound(wait, 0, 4 days));
        vm.warp(block.timestamp + wait);
        if (wait < 2 days) {
            vm.expectRevert();
            sr.enableVenue(address(nv));
            assertFalse(sr.isVenue(address(nv), 2));
        } else {
            sr.enableVenue(address(nv));
            assertTrue(sr.isVenue(address(nv), 2));
        }
    }
}
