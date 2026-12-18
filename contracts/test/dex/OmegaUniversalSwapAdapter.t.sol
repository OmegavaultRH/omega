// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {UniversalFixture} from "./UniversalFixture.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {ReentrantERC20} from "../../src/mocks/ReentrantERC20.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MaliciousSwapVenue} from "./mocks/UniversalMocks.sol";

contract OmegaUniversalSwapAdapterTest is UniversalFixture {
    // ================================================================ fee placement

    function test_inputFee_v3_wethToMeme() public {
        uint256 amountIn = 1e18;
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), amountIn, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        assertEq(q.feeToken, address(w9));
        uint256 fee = amountIn * uint256(STD_BPS) / 10_000;
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme)), amountIn - fee);
        uint256 before = _bal(address(meme), trader);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, expected);
        assertEq(_bal(address(meme), trader) - before, expected);
        FeeCollector.Receipt memory r = collector.getReceipt(collector.receiptKey(UNI_SWAP, rid));
        assertEq(r.asset, address(w9));
        assertEq(r.amount, fee);
        _assertAdapterClean();
    }

    function test_outputFee_v3_memeToWeth() public {
        uint256 amountIn = 10_000e18;
        U.UniversalSwapQuote memory q = _q(address(meme), address(w9), amountIn, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        assertEq(q.feeToken, address(w9));
        uint256 gross = v3.quotePath(_path2(address(meme), address(w9)), amountIn);
        uint256 fee = gross * uint256(STD_BPS) / 10_000;
        uint256 before = _bal(address(w9), trader);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, gross - fee);
        assertEq(_bal(address(w9), trader) - before, gross - fee);
        assertEq(collector.getReceipt(collector.receiptKey(UNI_SWAP, rid)).amount, fee);
        _assertAdapterClean();
    }

    function test_middleFee_twoLegs_memeToMeme2_viaWeth() public {
        uint256 amountIn = 10_000e18;
        U.Leg[] memory legs = _two(
            _v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9)),
            _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2))
        );
        U.UniversalSwapQuote memory q = _q(address(meme), address(meme2), amountIn, legs);
        assertEq(q.feeToken, address(w9));
        uint256 midAmt = v3.quotePath(_path2(address(meme), address(w9)), amountIn);
        uint256 fee = midAmt * uint256(STD_BPS) / 10_000;
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme2)), midAmt - fee);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, expected);
        FeeCollector.Receipt memory r = collector.getReceipt(collector.receiptKey(UNI_SWAP, rid));
        assertEq(r.asset, address(w9));
        assertEq(r.amount, fee);
        _assertAdapterClean();
    }

    function test_multiHop_singleLeg_usdcToMeme_viaWeth() public {
        bytes memory path = _path3(address(usdc), address(w9), address(meme));
        uint256 amountIn = 3_000e6;
        U.UniversalSwapQuote memory q = _q(address(usdc), address(meme), amountIn, _one(_v3Leg(path, address(usdc), address(meme))));
        assertEq(q.feeToken, address(usdc));
        uint256 fee = amountIn * uint256(STD_BPS) / 10_000;
        uint256 expected = v3.quotePath(path, amountIn - fee);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        _assertAdapterClean();
    }

    function test_noFeeAssetOnRoute_reverts() public {
        // meme -> meme2 through a v4 path that never surfaces a fee asset at a leg boundary.
        U.V4Hop[] memory h = new U.V4Hop[](2);
        h[0] = U.V4Hop({key: _key(address(0), address(meme), address(0)), zeroForOne: false});
        h[1] = U.V4Hop({key: _key(address(0), address(meme2), hookOk), zeroForOne: true});
        U.UniversalSwapQuote memory q = _q(address(meme), address(meme2), 1e18, _one(_v4Leg(h, address(meme), address(meme2))));
        vm.prank(trader);
        vm.expectRevert(U.NoFeeAssetOnRoute.selector);
        uni.swap(q, "");
        vm.expectRevert(U.NoFeeAssetOnRoute.selector);
        uni.feeSideFor(address(meme), address(0), address(meme2));
    }

    function test_feeTokenMustBeTheDerivedOne() public {
        U.UniversalSwapQuote memory q = _q(address(meme), address(w9), 1e18, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        q.feeToken = address(usdc);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.FeeTokenMismatch.selector, address(usdc), address(w9)));
        uni.swap(q, "");
    }

    function test_inputFeeAssetWins_overOutputFeeAsset() public {
        // usdc -> w9: both are fee assets; the fee is taken from the input.
        U.UniversalSwapQuote memory q = _q(address(usdc), address(w9), 3_000e6, _one(_v3Leg(_path2(address(usdc), address(w9)), address(usdc), address(w9))));
        assertEq(q.feeToken, address(usdc));
        (, bytes32 rid) = _swap(q);
        assertEq(collector.getReceipt(collector.receiptKey(UNI_SWAP, rid)).amount, 3_000e6 * uint256(STD_BPS) / 10_000);
    }

    // ================================================================ governed fee rate

    function test_stablePair_usesStableProduct() public {
        U.UniversalSwapQuote memory q = _q(address(usdc), address(usdg), 10_000e6, _one(_v3Leg(_path2(address(usdc), address(usdg)), address(usdc), address(usdg))));
        assertEq(q.feeBps, STABLE_BPS);
        (, bytes32 rid) = _swap(q);
        assertEq(collector.getReceipt(collector.receiptKey(UNI_SWAP, rid)).amount, 10_000e6 * uint256(STABLE_BPS) / 10_000);
        assertTrue(uni.isStableAsset(address(usdc)));
        assertEq(uni.stableAssets().length, 2);
    }

    function test_feeChangedAfterQuote_reverts() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        feeCfg.set(keccak256("SWAP_STANDARD"), 25); // a decrease, still refused: the quote binds the exact rate
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.FeeMismatch.selector, STD_BPS, uint16(25)));
        uni.swap(q, "");
        q.feeBps = 25;
        _swap(q);
    }

    function test_feeConfigAboveCeiling_refusedByAdapter() public {
        feeCfg.set(keccak256("SWAP_STANDARD"), 101);
        vm.expectRevert(abi.encodeWithSelector(U.FeeBpsTooHigh.selector, uint16(101)));
        uni.currentFeeBps(address(w9), address(meme));
        U.UniversalSwapQuote memory q;
        q.user = trader;
        q.tokenIn = address(w9);
        q.tokenOut = address(meme);
        q.amountIn = 1e18;
        q.legs = _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme)));
        q.feeToken = address(w9);
        q.feeBps = 101;
        q.minAmountOut = 1;
        q.recipient = trader;
        q.nonce = 77;
        q.deadline = uint64(block.timestamp + 60);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.FeeBpsTooHigh.selector, uint16(101)));
        uni.swap(q, "");
    }

    function test_zeroFeeRate_works_noReceipt() public {
        feeCfg.set(keccak256("SWAP_STANDARD"), 0);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        uint256 count = collector.receiptCount();
        _swap(q);
        assertEq(collector.receiptCount(), count);
    }

    function test_constructor_guards() public {
        address[] memory none = new address[](0);
        vm.expectRevert(Roles.ZeroAddress.selector);
        new U(admin, collector, IOmegaFeeConfig(address(0)), UNI_SWAP, address(w9), none, VENUE_DELAY);
        vm.expectRevert(abi.encodeWithSelector(U.VenueDelayTooShort.selector, uint64(1 days)));
        new U(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI_SWAP, address(w9), none, 1 days);
        address[] memory many = new address[](9);
        for (uint256 i = 0; i < 9; ++i) many[i] = address(uint160(1000 + i));
        vm.expectRevert(U.TooManyStableAssets.selector);
        new U(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI_SWAP, address(w9), many, VENUE_DELAY);
    }

    function test_feeSettlesThroughRealRevenueRouter_40_50_10() public {
        U.UniversalSwapQuote memory q = _q(address(meme), address(w9), 100_000e18, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        (, bytes32 rid) = _swap(q);
        uint256 fee = collector.getReceipt(collector.receiptKey(UNI_SWAP, rid)).amount;
        assertGt(fee, 0);
        vm.warp(block.timestamp + SETTLEMENT_DELAY + 1);
        router.settle(address(w9), _one(collector.receiptKey(UNI_SWAP, rid)));
        assertEq(w9.balanceOf(address(reserve)), fee * 4000 / 10_000);
        assertEq(w9.balanceOf(address(distributor)), fee * 5000 / 10_000);
        assertEq(w9.balanceOf(address(team)), fee * 1000 / 10_000);
    }

    // ================================================================ v4

    function test_v4_nativePool_wethIn_memeOut() public {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(_hop(k, true), address(w9), address(meme))));
        uint256 fee = 1e18 * uint256(STD_BPS) / 10_000;
        uint256 expected = pm.quote(k, true, 1e18 - fee);
        uint256 pmEth = address(pm).balance;
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        assertEq(address(pm).balance, pmEth + 1e18 - fee, "ETH settled into the PoolManager");
        _assertAdapterClean();
    }

    function test_v4_nativePool_memeIn_wethOut_outputFee() public {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        U.UniversalSwapQuote memory q = _q(address(meme), address(w9), 10_000e18, _one(_v4Leg(_hop(k, false), address(meme), address(w9))));
        uint256 gross = pm.quote(k, false, 10_000e18);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, gross - gross * uint256(STD_BPS) / 10_000);
        assertEq(collector.getReceipt(collector.receiptKey(UNI_SWAP, rid)).asset, address(w9));
        _assertAdapterClean();
    }

    function test_v4_erc20Pool_usdcToMeme() public {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(usdc), address(meme), address(0));
        bool z = address(usdc) < address(meme);
        U.UniversalSwapQuote memory q = _q(address(usdc), address(meme), 1_000e6, _one(_v4Leg(_hop(k, z), address(usdc), address(meme))));
        uint256 expected = pm.quote(k, z, 1_000e6 - 1_000e6 * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        _assertAdapterClean();
    }

    function test_v4_thenV3_middleFee() public {
        // meme --(v4 native pool)--> WETH --(v3)--> meme2 ; fee taken in WETH in the middle
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        U.Leg[] memory legs = _two(_v4Leg(_hop(k, false), address(meme), address(w9)), _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2)));
        U.UniversalSwapQuote memory q = _q(address(meme), address(meme2), 50_000e18, legs);
        assertEq(q.feeToken, address(w9));
        uint256 mid = pm.quote(k, false, 50_000e18);
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme2)), mid - mid * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        _assertAdapterClean();
    }

    function test_v4_multiHop_memeToMeme2_viaNative_inOneLeg_thenNeedsFeeAsset() public {
        // A two-hop v4 leg meme -> ETH -> meme2 hides the fee asset inside the PoolManager: refused.
        test_noFeeAssetOnRoute_reverts();
    }

    function test_v4_allowlistedHook_ok_unlistedHook_refused() public {
        IV4PoolManagerSwap.PoolKey memory good = _key(address(0), address(meme2), hookOk);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme2), 1e18, _one(_v4Leg(_hop(good, true), address(w9), address(meme2))));
        _swap(q);
        IV4PoolManagerSwap.PoolKey memory bad = _key(address(0), address(meme2), hookBad);
        q = _q(address(w9), address(meme2), 1e18, _one(_v4Leg(_hop(bad, true), address(w9), address(meme2))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, hookBad, uint8(3)));
        uni.swap(q, "");
    }

    function test_v4_partialFill_reverts() public {
        pm.setPartialFill(true);
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(_hop(k, true), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.V4PartialFill.selector);
        uni.swap(q, "");
    }

    function test_v4_unlockCallback_onlyActivePoolManager() public {
        vm.expectRevert(U.NotPoolManager.selector);
        uni.unlockCallback(abi.encode(uint256(1), bytes("")));
        vm.prank(address(pm)); // the real PM address, but not inside a swap of this adapter
        vm.expectRevert(U.NotPoolManager.selector);
        uni.unlockCallback(abi.encode(uint256(1), bytes("")));
    }

    function test_v4_badHops_refused() public {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        // wrong direction: input currency would be meme, leg says w9
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(_hop(k, false), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.InvalidPath.selector);
        uni.swap(q, "");
        // unsorted key
        IV4PoolManagerSwap.PoolKey memory u = k;
        (u.currency0, u.currency1) = (k.currency1, k.currency0);
        q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(_hop(u, false), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.InvalidPath.selector);
        uni.swap(q, "");
        // too many hops
        U.V4Hop[] memory h = new U.V4Hop[](5);
        for (uint256 i = 0; i < 5; ++i) h[i] = U.V4Hop({key: k, zeroForOne: i % 2 == 0});
        q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(h, address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.InvalidPath.selector);
        uni.swap(q, "");
    }

    // ================================================================ native ETH in

    function test_ethIn_wrapped_asWeth() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        uint256 ethBefore = trader.balance;
        uint256 wBefore = w9.balanceOf(trader);
        vm.prank(trader);
        uni.swap{value: 1e18}(q, "");
        assertEq(trader.balance, ethBefore - 1e18);
        assertEq(w9.balanceOf(trader), wBefore, "WETH balance untouched");
        _assertAdapterClean();
    }

    function test_ethIn_mismatch_refused() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.NativeValueMismatch.selector);
        uni.swap{value: 1e18 - 1}(q, "");
        // a relayer may not attach ETH on the user's behalf
        bytes memory sig = _sign(traderPk, q);
        vm.deal(relayerAddr(), 1e18);
        vm.prank(relayerAddr());
        vm.expectRevert(U.NativeValueMismatch.selector);
        uni.swap{value: 1e18}(q, sig);
        // ETH with a non-WETH input
        q = _q(address(usdc), address(meme), 1e6, _one(_v3Leg(_path3(address(usdc), address(w9), address(meme)), address(usdc), address(meme))));
        vm.prank(trader);
        vm.expectRevert(U.NativeValueMismatch.selector);
        uni.swap{value: 1}(q, "");
    }

    function test_directEth_refused() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(uni).call{value: 1}("");
        assertFalse(ok);
    }

    function relayerAddr() internal returns (address) {
        return makeAddr("relayer");
    }

    // ================================================================ extension venue

    function test_extensionVenue_honest_memeOut() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_venueLeg(address(venue), address(w9), address(meme))));
        uint256 expected = venue.quote(address(w9), address(meme), 1e18 - 1e18 * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        _assertAdapterClean();
    }

    function test_maliciousVenue_everyMode_reverts() public {
        MaliciousSwapVenue.Mode[5] memory modes = [
            MaliciousSwapVenue.Mode.PullLess,
            MaliciousSwapVenue.Mode.PullMore,
            MaliciousSwapVenue.Mode.SendNothing,
            MaliciousSwapVenue.Mode.SendElsewhere,
            MaliciousSwapVenue.Mode.PullNothing
        ];
        for (uint256 i = 0; i < modes.length; ++i) {
            badVenue.setMode(modes[i]);
            U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
            uint256 before = w9.balanceOf(trader);
            vm.prank(trader);
            (bool ok,) = address(uni).call(abi.encodeCall(U.swap, (q, "")));
            assertFalse(ok, "malicious venue mode must revert");
            assertEq(w9.balanceOf(trader), before);
        }
        _assertAdapterClean();
    }

    function test_venueReentry_blocked() public {
        U.UniversalSwapQuote memory inner = _q(address(w9), address(meme), 1e17, _one(_venueLeg(address(venue), address(w9), address(meme))));
        badVenue.setReentry(address(uni), abi.encodeCall(U.swap, (inner, _sign(traderPk, inner))));
        badVenue.setMode(MaliciousSwapVenue.Mode.Reenter);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
        _swap(q);
        assertFalse(badVenue.reentrySucceeded(), "reentrant swap must fail");
        assertFalse(uni.nonceUsed(trader, inner.nonce));
        _assertAdapterClean();
    }

    function test_venueKindIsBound() public {
        // The v3 router is allowlisted as KIND_V3 only; using it as an extension venue is refused.
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_venueLeg(address(v3), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, address(v3), uint8(2)));
        uni.swap(q, "");
    }

    // ================================================================ hostile tokens

    function test_feeOnTransferOutput_minOutCheckedOnReceived() public {
        uint256 amountIn = 1e18;
        U.UniversalSwapQuote memory q = _q(address(w9), address(fot), amountIn, _one(_v3Leg(_path2(address(w9), address(fot)), address(w9), address(fot))));
        uint256 quoted = v3.quotePath(_path2(address(w9), address(fot)), amountIn - amountIn * uint256(STD_BPS) / 10_000);
        // Pool sends `quoted` to the adapter (-5%), adapter forwards (-5% again): recipient gets ~90.25%.
        uint256 arrived = quoted - quoted * 500 / 10_000;
        uint256 received = arrived - arrived * 500 / 10_000;
        q.minAmountOut = received + 1;
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.InsufficientOutput.selector, received, received + 1));
        uni.swap(q, "");
        q.minAmountOut = received;
        (uint256 out,) = _swap(q);
        assertEq(out, received);
        _assertAdapterClean();
    }

    function test_feeOnTransferInput_outputFee_tolerated() public {
        uint256 amountIn = 10_000e18;
        U.UniversalSwapQuote memory q = _q(address(fot), address(w9), amountIn, _one(_v3Leg(_path2(address(fot), address(w9)), address(fot), address(w9))));
        uint256 received = amountIn - amountIn * 500 / 10_000;
        uint256 gross = v3.quotePath(_path2(address(fot), address(w9)), received);
        (uint256 out,) = _swap(q);
        assertEq(out, gross - gross * uint256(STD_BPS) / 10_000);
        _assertAdapterClean();
    }

    function test_honeypot_buyOk_sellReverts() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(honey), 1e18, _one(_v3Leg(_path2(address(w9), address(honey)), address(w9), address(honey))));
        honey.setExempt(address(uni), true); // the token lets the adapter forward on a buy
        _swap(q);
        assertGt(honey.balanceOf(trader), 0);
        q = _q(address(honey), address(w9), 1e18, _one(_v3Leg(_path2(address(honey), address(w9)), address(honey), address(w9))));
        vm.prank(trader);
        vm.expectRevert();
        uni.swap(q, "");
        _assertAdapterClean();
    }

    function test_reentrantToken_cannotReenter() public {
        ReentrantERC20 rt = new ReentrantERC20();
        rt.mint(address(v3), 1_000_000e18);
        _fund(address(w9), address(v3), 100e18);
        v3.seedPool(address(w9), address(rt), F, 100e18, 1_000_000e18);
        U.UniversalSwapQuote memory inner = _q(address(w9), address(meme), 1e17, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        rt.arm(address(uni), abi.encodeCall(U.swap, (inner, _sign(traderPk, inner))));
        U.UniversalSwapQuote memory q = _q(address(w9), address(rt), 1e18, _one(_v3Leg(_path2(address(w9), address(rt)), address(w9), address(rt))));
        _swap(q);
        assertEq(rt.reentryAttempts(), 1);
        assertFalse(rt.lastCallSucceeded());
        assertEq(bytes4(rt.lastReturnData()), bytes4(keccak256("Reentrancy()")));
        assertFalse(uni.nonceUsed(trader, inner.nonce));
        _assertAdapterClean();
    }

    function test_revertingToken_revertsWholeSwap() public {
        q_revert();
    }

    function q_revert() internal {
        // honey held by trader (exempt off) cannot even be pulled: whole call reverts, nothing moves.
        honey.mint(trader, 10e18);
        U.UniversalSwapQuote memory q = _q(address(honey), address(w9), 1e18, _one(_v3Leg(_path2(address(honey), address(w9)), address(honey), address(w9))));
        uint256 n = collector.receiptCount();
        vm.prank(trader);
        vm.expectRevert();
        uni.swap(q, "");
        assertEq(collector.receiptCount(), n);
        assertEq(honey.balanceOf(trader), 10e18);
    }

    // ================================================================ quote binding / auth

    function test_relayedWithSignature() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        bytes memory sig = _sign(traderPk, q);
        vm.prank(relayerAddr());
        uni.swap(q, sig);
        assertTrue(uni.nonceUsed(trader, q.nonce));
    }

    function test_signatureBindsEveryLegField() public {
        U.Leg memory l0 = _v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9));
        U.Leg memory l1 = _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2));
        U.UniversalSwapQuote memory q = _q(address(meme), address(meme2), 10_000e18, _two(l0, l1));
        bytes memory sig = _sign(traderPk, q);
        bytes32 h0 = uni.quoteHash(q);
        // route data (different pool fee tier)
        U.UniversalSwapQuote memory t = _clone(q);
        t.legs = _two(l0, _v3Leg(abi.encodePacked(address(w9), uint24(500), address(meme2)), address(w9), address(meme2)));
        assertTrue(uni.quoteHash(t) != h0);
        _expectBadSig(t, sig);
        // venue and kind
        t = _clone(q);
        t.legs = _two(l0, _venueLeg(address(venue), address(w9), address(meme2)));
        assertTrue(uni.quoteHash(t) != h0);
        _expectBadSig(t, sig);
        // recipient
        t = _clone(q);
        t.recipient = makeAddr("thief");
        _expectBadSig(t, sig);
        // minOut
        t = _clone(q);
        t.minAmountOut = 2;
        _expectBadSig(t, sig);
        // the original still works
        vm.prank(relayerAddr());
        uni.swap(q, sig);
    }

    function _clone(U.UniversalSwapQuote memory q) internal pure returns (U.UniversalSwapQuote memory t) {
        t = abi.decode(abi.encode(q), (U.UniversalSwapQuote));
    }

    function _expectBadSig(U.UniversalSwapQuote memory t, bytes memory sig) internal {
        vm.prank(relayerAddr());
        vm.expectRevert(U.BadSignature.selector);
        uni.swap(t, sig);
    }

    function test_quoteHash_bindsChainIdAndAdapter() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        bytes32 h1 = uni.quoteHash(q);
        vm.chainId(block.chainid + 1);
        assertTrue(uni.quoteHash(q) != h1);
    }

    function test_badSignatures() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        (, uint256 otherPk) = makeAddrAndKey("other");
        bytes memory otherSig = _sign(otherPk, q);
        bytes memory sig = _sign(traderPk, q);
        vm.startPrank(relayerAddr());
        vm.expectRevert(U.BadSignature.selector);
        uni.swap(q, otherSig);
        vm.expectRevert(U.BadSignature.selector);
        uni.swap(q, hex"00");
        // high-s malleated copy
        bytes32 s = bytes32(uint256(0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141) - uint256(_word(sig, 32)));
        bytes memory mall = abi.encodePacked(_word(sig, 0), s, uint8(sig[64]) == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(U.BadSignature.selector);
        uni.swap(q, mall);
        vm.stopPrank();
    }

    function _word(bytes memory b, uint256 o) internal pure returns (bytes32 w) {
        assembly {
            w := mload(add(add(b, 32), o))
        }
    }

    function test_nonceReplay_and_cancel() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        _swap(q);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.NonceAlreadyUsed.selector, trader, q.nonce));
        uni.swap(q, "");
        U.UniversalSwapQuote memory q2 = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        bytes memory sig = _sign(traderPk, q2);
        vm.prank(trader);
        uni.cancelNonce(q2.nonce);
        vm.prank(relayerAddr());
        vm.expectRevert(abi.encodeWithSelector(U.NonceAlreadyUsed.selector, trader, q2.nonce));
        uni.swap(q2, sig);
    }

    function test_deadline_and_slippage_guards() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        q.deadline = uint64(block.timestamp + 1 hours + 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.DeadlineTooFar.selector, q.deadline, uint64(block.timestamp + 1 hours)));
        uni.swap(q, "");
        q.deadline = uint64(block.timestamp + 1 hours);
        q.minAmountOut = 0;
        vm.prank(trader);
        vm.expectRevert(U.NoSlippageProtection.selector);
        uni.swap(q, "");
        q.minAmountOut = 1;
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.QuoteExpired.selector, q.deadline));
        uni.swap(q, "");
    }

    function test_minOut_enforced() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme)), 1e18 - 1e18 * uint256(STD_BPS) / 10_000);
        q.minAmountOut = expected + 1;
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.InsufficientOutput.selector, expected, expected + 1));
        uni.swap(q, "");
    }

    function test_invalidRecipients() public {
        address[7] memory bad = [address(0), address(1), address(2), address(uni), address(collector), address(v3), address(w9)];
        for (uint256 i = 0; i < bad.length; ++i) {
            U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
            q.recipient = bad[i];
            vm.prank(trader);
            vm.expectRevert(abi.encodeWithSelector(U.InvalidRecipient.selector, bad[i]));
            uni.swap(q, "");
        }
    }

    function test_otherRecipient_receives() public {
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        q.recipient = bob;
        (uint256 out,) = _swap(q);
        assertEq(meme.balanceOf(bob), out);
    }

    // ================================================================ route validation

    function test_routeShape_refused() public {
        U.Leg memory a = _v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9));
        U.Leg memory b = _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2));
        // three legs
        U.Leg[] memory three = new U.Leg[](3);
        (three[0], three[1], three[2]) = (a, b, b);
        _expectRoute(_q(address(meme), address(meme2), 1e18, three), U.InvalidRoute.selector);
        // zero legs
        _expectRoute(_q(address(meme), address(meme2), 1e18, new U.Leg[](0)), U.InvalidRoute.selector);
        // legs do not chain
        _expectRoute(_q(address(meme), address(meme2), 1e18, _two(a, _v3Leg(_path2(address(usdc), address(meme2)), address(usdc), address(meme2)))), U.InvalidRoute.selector);
        // ends do not match the quote
        _expectRoute(_q(address(meme), address(meme), 1e18, _one(a)), U.InvalidTokens.selector);
        _expectRoute(_q(address(meme), address(usdc), 1e18, _one(a)), U.InvalidRoute.selector);
        // path endpoints differ from the leg tokens
        _expectRoute(_q(address(meme), address(w9), 1e18, _one(_v3Leg(_path2(address(meme2), address(w9)), address(meme), address(w9)))), U.InvalidPath.selector);
        // malformed / too-long path
        _expectRoute(_q(address(meme), address(w9), 1e18, _one(_v3Leg(abi.encodePacked(address(meme), address(w9)), address(meme), address(w9)))), U.InvalidPath.selector);
        bytes memory longPath = abi.encodePacked(address(meme), F, address(usdc), F, address(meme2), F, address(usdc), F, address(meme2), F, address(w9));
        _expectRoute(_q(address(meme), address(w9), 1e18, _one(_v3Leg(longPath, address(meme), address(w9)))), U.InvalidPath.selector);
        // unknown leg kind
        U.Leg memory k = a;
        k.kind = 7;
        _expectRoute(_q(address(meme), address(w9), 1e18, _one(k)), abi.encodeWithSelector(U.BadKind.selector, uint8(7)));
    }

    function test_midEqualsEnd_refused() public {
        U.Leg memory a = _v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme));
        U.Leg memory b = _v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9));
        // w9 -> meme -> w9 would be tokenIn == tokenOut (InvalidTokens); meme->w9->? same token round trip refused too
        _expectRoute(_q(address(w9), address(w9), 1e18, _two(a, b)), U.InvalidTokens.selector);
    }

    function _expectRoute(U.UniversalSwapQuote memory q, bytes4 sel) internal {
        _expectRoute(q, abi.encodeWithSelector(sel));
    }

    function _expectRoute(U.UniversalSwapQuote memory q, bytes memory err) internal {
        vm.prank(trader);
        vm.expectRevert(err);
        uni.swap(q, "");
    }

    // ================================================================ venue allowlist

    function test_venueTimelock_and_roles() public {
        MockERC20 r = new MockERC20("router stand-in", "R", 18);
        vm.prank(stranger);
        vm.expectRevert();
        uni.proposeVenue(address(r), 0);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(U.BadKind.selector, uint8(5)));
        uni.proposeVenue(address(r), 5);
        vm.prank(admin);
        vm.expectRevert(Roles.ZeroAddress.selector);
        uni.proposeVenue(makeAddr("eoa"), 0);
        vm.prank(admin);
        uni.proposeVenue(address(r), 0);
        vm.expectRevert(abi.encodeWithSelector(U.VenueTimelocked.selector, address(r), uint64(block.timestamp + VENUE_DELAY)));
        uni.enableVenue(address(r));
        vm.prank(venueGuardian);
        uni.cancelVenueProposal(address(r));
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotProposed.selector, address(r)));
        uni.enableVenue(address(r));
        // guardian disables immediately
        vm.prank(venueGuardian);
        uni.disableVenue(address(v3));
        assertFalse(uni.isVenue(address(v3), 0));
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(U.VenueNotEnabled.selector, address(v3), uint8(0)));
        uni.swap(q, "");
        vm.prank(stranger);
        vm.expectRevert();
        uni.disableVenue(address(pm));
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(U.VenueAlreadyEnabled.selector, address(pm)));
        uni.proposeVenue(address(pm), 1);
    }

    // ================================================================ intake state

    function test_pausedCollector_stopsAllSwaps() public {
        vm.prank(pauser);
        collector.pause();
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        uni.swap(q, "");
    }

    function test_productRepointed_stopsSwaps() public {
        vm.prank(admin);
        collector.setProductActive(UNI_SWAP, false);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, UNI_SWAP, address(uni)));
        uni.swap(q, "");
    }

    function test_strayDonation_doesNotBreakOrLeak() public {
        // Someone donates meme to the adapter: swaps still work and the donation is neither used nor paid out.
        meme.mint(address(uni), 5e18);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        _swap(q);
        assertEq(meme.balanceOf(address(uni)), 5e18);
    }

    // ================================================================ v2 + v4 fee cap

    function test_v2_inputFee_wethToMeme() public {
        uint256 amountIn = 1e18;
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), amountIn, _one(_v2Leg(_p(address(w9), address(meme)))));
        uint256 expected = _v2Quote(_p(address(w9), address(meme)), amountIn - amountIn * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        _assertAdapterClean();
    }

    function test_v2_multiHop_outputFee_meme2ToWeth_viaMeme() public {
        address[] memory path = _p3(address(meme2), address(meme), address(w9));
        U.UniversalSwapQuote memory q = _q(address(meme2), address(w9), 1_000e9, _one(_v2Leg(path)));
        uint256 gross = _v2Quote(path, 1_000e9);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, gross - gross * uint256(STD_BPS) / 10_000);
        assertEq(collector.getReceipt(collector.receiptKey(UNI_SWAP, rid)).asset, address(w9));
        _assertAdapterClean();
    }

    function test_v2_feeOnTransferInput_supported() public {
        // FoT input into a v2 pair works (the pair's real input is measured), unlike v3/v4 pools.
        U.UniversalSwapQuote memory q = _q(address(fot), address(w9), 1_000e18, _one(_v2Leg(_p(address(fot), address(w9)))));
        (uint256 out,) = _swap(q);
        assertGt(out, 0);
        _assertAdapterClean();
    }

    function test_v2_thenV3_middleFee() public {
        U.Leg[] memory legs = _two(_v2Leg(_p(address(meme), address(w9))), _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2)));
        U.UniversalSwapQuote memory q = _q(address(meme), address(meme2), 10_000e18, legs);
        uint256 mid = _v2Quote(_p(address(meme), address(w9)), 10_000e18);
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme2)), mid - mid * uint256(STD_BPS) / 10_000);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        _assertAdapterClean();
    }

    function test_v2_badPaths_refused() public {
        // missing pair
        _expectRoute(_q(address(w9), address(meme2), 1e18, _one(_v2Leg(_p(address(w9), address(meme2))))), U.InvalidPath.selector);
        // endpoints differ from the leg
        U.Leg memory l = _v2Leg(_p(address(w9), address(meme)));
        l.tokenOut = address(meme2);
        _expectRoute(_q(address(w9), address(meme2), 1e18, _one(l)), U.InvalidPath.selector);
        // too long
        address[] memory longPath = new address[](6);
        for (uint256 i = 0; i < 6; ++i) longPath[i] = i % 2 == 0 ? address(w9) : address(meme);
        _expectRoute(_q(address(w9), address(meme), 1e18, _one(_v2Leg(longPath))), U.InvalidPath.selector);
        // kind 3 (hook) is never a leg kind
        U.Leg memory h = _v2Leg(_p(address(w9), address(meme)));
        h.kind = 3;
        _expectRoute(_q(address(w9), address(meme), 1e18, _one(h)), abi.encodeWithSelector(U.BadKind.selector, uint8(3)));
    }

    function test_v4_trapFeePool_refused() public {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        k.fee = 800_000; // 80% LP fee: a trap pool
        _seedV4(k, 1e18, 1e18);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(_hop(k, true), address(w9), address(meme))));
        _expectRoute(q, abi.encodeWithSelector(U.V4FeeTooHigh.selector, uint24(800_000)));
        k.fee = 0x800000; // dynamic fee without a hook
        q = _q(address(w9), address(meme), 1e18, _one(_v4Leg(_hop(k, true), address(w9), address(meme))));
        _expectRoute(q, abi.encodeWithSelector(U.V4FeeTooHigh.selector, uint24(0x800000)));
    }

    // ================================================================ EIP-712 cross-check with packages/chain

    /// @dev Same vector as packages/chain/src/universalSwap.test.ts ("matches the Solidity quoteHash vector").
    function test_quoteHash_matchesTypeScriptVector() public {
        vm.chainId(4663);
        address fixedAddr = address(0xA11CE);
        address[] memory stables = new address[](0);
        deployCodeTo(
            "OmegaUniversalSwapAdapter.sol:OmegaUniversalSwapAdapter",
            abi.encode(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI_SWAP, address(w9), stables, VENUE_DELAY),
            fixedAddr
        );
        address W = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
        address T1 = 0x1111111111111111111111111111111111111111;
        address T2 = 0x2222222222222222222222222222222222222222;
        address[] memory p = new address[](2);
        (p[0], p[1]) = (T1, W);
        U.V4Hop[] memory h = new U.V4Hop[](1);
        h[0] = U.V4Hop({
            key: IV4PoolManagerSwap.PoolKey({currency0: address(0), currency1: T2, fee: 0, tickSpacing: 200, hooks: 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc}),
            zeroForOne: true
        });
        U.Leg[] memory legs = new U.Leg[](2);
        legs[0] = U.Leg({kind: 4, venue: 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f, tokenIn: T1, tokenOut: W, data: abi.encode(p)});
        legs[1] = U.Leg({kind: 1, venue: 0x8366a39CC670B4001A1121B8F6A443A643e40951, tokenIn: W, tokenOut: T2, data: abi.encode(h)});
        U.UniversalSwapQuote memory q = U.UniversalSwapQuote({
            user: address(0xbeef),
            tokenIn: T1,
            tokenOut: T2,
            amountIn: 123456789,
            legs: legs,
            feeToken: W,
            feeBps: 30,
            minAmountOut: 1000,
            recipient: address(0xbeef),
            nonce: 77,
            deadline: 1900000000
        });
        assertEq(U(payable(fixedAddr)).quoteHash(q), 0xd1fd6d7f6467fe9f1e762c106e9c1bab5c1ebdcaebb66dcf8c5c530ccc02967d);
    }

    // ================================================================ fuzz

    function testFuzz_inputFee_v3(uint256 amountIn) public {
        amountIn = bound(amountIn, 1e9, 40e18);
        U.UniversalSwapQuote memory q = _q(address(w9), address(meme), amountIn, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        uint256 fee = amountIn * uint256(STD_BPS) / 10_000;
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme)), amountIn - fee);
        uint256 collBefore = w9.balanceOf(address(collector));
        uint256 userBefore = w9.balanceOf(trader);
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        assertEq(w9.balanceOf(address(collector)) - collBefore, fee);
        assertEq(userBefore - w9.balanceOf(trader), amountIn);
        _assertAdapterClean();
    }

    function testFuzz_outputFee_v4(uint256 amountIn) public {
        amountIn = bound(amountIn, 1e12, 500_000e18);
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        U.UniversalSwapQuote memory q = _q(address(meme), address(w9), amountIn, _one(_v4Leg(_hop(k, false), address(meme), address(w9))));
        uint256 gross = pm.quote(k, false, amountIn);
        vm.assume(gross > 1);
        uint256 collBefore = w9.balanceOf(address(collector));
        (uint256 out,) = _swap(q);
        uint256 fee = gross * uint256(STD_BPS) / 10_000;
        assertEq(out, gross - fee);
        assertEq(w9.balanceOf(address(collector)) - collBefore, fee);
        _assertAdapterClean();
    }

    function testFuzz_middleFee(uint256 amountIn, uint16 bps) public {
        amountIn = bound(amountIn, 1e15, 200_000e18);
        bps = uint16(bound(bps, 0, 100));
        feeCfg.set(keccak256("SWAP_STANDARD"), bps);
        U.Leg[] memory legs = _two(
            _v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9)),
            _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2))
        );
        U.UniversalSwapQuote memory q = _q(address(meme), address(meme2), amountIn, legs);
        uint256 mid = v3.quotePath(_path2(address(meme), address(w9)), amountIn);
        uint256 fee = mid * bps / 10_000;
        uint256 expected = v3.quotePath(_path2(address(w9), address(meme2)), mid - fee);
        vm.assume(expected > 0);
        uint256 collBefore = w9.balanceOf(address(collector));
        (uint256 out,) = _swap(q);
        assertEq(out, expected);
        assertEq(w9.balanceOf(address(collector)) - collBefore, fee);
        assertLe(fee * 10_000, mid * 100, "fee never above 1% of the fee-side amount");
        _assertAdapterClean();
    }

    function testFuzz_feeOnTransferTax(uint16 taxBps, uint256 amountIn) public {
        taxBps = uint16(bound(taxBps, 0, 3000));
        amountIn = bound(amountIn, 1e12, 10e18);
        MockERC20 t = MockERC20(address(new FotVar(taxBps)));
        t.mint(address(v3), 1_000_000e18);
        _fund(address(w9), address(v3), 100e18);
        v3.seedPool(address(w9), address(t), F, 100e18, 1_000_000e18);
        U.UniversalSwapQuote memory q = _q(address(w9), address(t), amountIn, _one(_v3Leg(_path2(address(w9), address(t)), address(w9), address(t))));
        uint256 before = t.balanceOf(trader);
        (uint256 out,) = _swap(q);
        assertEq(t.balanceOf(trader) - before, out, "reported = actually received");
        assertEq(t.balanceOf(address(uni)), 0);
    }
}

/// TEST ONLY: fee-on-transfer token with a configurable tax.
contract FotVar is MockERC20 {
    uint256 public immutable tax;

    constructor(uint256 t) MockERC20("FoT var (test)", "FOTV", 18) {
        tax = t;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        uint256 f = amount * tax / 10_000;
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount - f;
        totalSupply -= f;
        emit Transfer(from, to, amount - f);
    }
}
