// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../src/dex/OmegaSwapRouter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function deposit() external payable;
}

interface IQuoterV2F {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160, uint32, uint256);
}

interface IPonsFactoryF {
    struct Launch {
        address token;
        address curve;
        address deployer;
        address creatorFeeRecipient;
        address pairToken;
        uint256 graduationThreshold;
        uint24 poolFee;
        int24 tickSpacing;
        uint256 creatorTaxBps;
        bool buybackEnabled;
        uint8 phase;
        uint256 sweptQuote;
        uint256 sweptTokens;
        uint256 sweptAt;
        bool exists;
    }

    function getLaunchedToken(address token) external view returns (Launch memory);
}

/// FORK TEST — OmegaSwapRouter deployed on a fork of Robinhood Chain 4663 exactly as the add-on plan deploys it
/// (contracts/script/deploy/swaprouter.plan.mjs): SINK mode into the LIVE payments OmegaFeeSink, the LIVE FeeCollector,
/// OmegaFeeConfig (governed 0.30% / 0.10%), AssetRegistry, RevenueRouter, and the real Uniswap v2 / v3 / v4 venues, Pons
/// hooks and a Pons v2 curve. Synthetic user, no keys; nothing leaves the local EVM.
///
/// Opt-in:  OMEGA_FORK=1 [OMEGA_FORK_RPC=http://127.0.0.1:8746] forge test --match-contract OmegaSwapRouterFork -vv
/// Long-tail pools move: pin them with OMEGA_FORK_SR_V2_TOKEN, OMEGA_FORK_SR_V4_TOKEN (+ _FEE, _TS), OMEGA_FORK_SR_PONS3_TOKEN,
/// OMEGA_FORK_SR_PONS2_TOKEN, OMEGA_FORK_SR_CURVE_TOKEN. A venue whose pinned pool no longer trades is skipped, never
/// counted as a pass.
contract OmegaSwapRouterForkTest is Test {
    // Live Omega contracts (contracts/deployments/4663/omega.json).
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    IOmegaFeeConfig internal constant FEE_CONFIG = IOmegaFeeConfig(0x63380b032F05Cfe174beb0e70C843870C8F67aD2);
    OmegaFeeSink internal constant PAYMENTS_SINK = OmegaFeeSink(payable(0xb5f35AA91708c4F545b3510ADAeb8b334f443A69));
    RevenueRouter internal constant REVENUE = RevenueRouter(payable(0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2));
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    // Third-party venues (verified, docs/research/tokens-and-launchpads-4663.md).
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant V2_FACTORY = 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f;
    address internal constant PONS_V3_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address internal constant PONS_V2_HOOK = 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044;
    address internal constant PONS_V2_FACTORY = 0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e;

    bytes32 internal constant PAYMENTS_PID = keccak256("omega.product.payments.fees.v1");

    bool internal forked;
    R internal sr;
    address internal user = makeAddr("fork-router-user");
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
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663, "not 4663");
        forked = true;
        address live = vm.envOr("OMEGA_FORK_SR_LIVE", address(0));
        sr = live != address(0) ? R(payable(live)) : _deployLikeThePlan();
        vm.deal(user, 50 ether);
        vm.startPrank(user);
        IERC20F(WETH).deposit{value: 10 ether}();
        IERC20F(WETH).approve(address(sr), type(uint256).max);
        IERC20F(USDG).approve(address(sr), type(uint256).max);
        vm.stopPrank();
    }

    /// Same constructor arguments as contracts/deploy/swaprouter.config.json (the add-on plan).
    function _deployLikeThePlan() internal returns (R r) {
        address[] memory stables = new address[](1);
        stables[0] = USDG;
        address[] memory v = new address[](5);
        uint8[] memory k = new uint8[](5);
        (v[0], k[0]) = (SWAP_ROUTER02, 0);
        (v[1], k[1]) = (POOL_MANAGER, 1);
        (v[2], k[2]) = (V2_FACTORY, 4);
        (v[3], k[3]) = (PONS_V3_HOOK, 3);
        (v[4], k[4]) = (PONS_V2_HOOK, 3);
        r = new R(FOUNDER, COLLECTOR, FEE_CONFIG, bytes32(0), address(PAYMENTS_SINK), WETH, stables, 2 days, v, k, PONS_V2_FACTORY);
    }

    // ---------------------------------------------------------------- helpers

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

    function _v4Key(address token, uint24 fee, int24 ts, address hooks) internal pure returns (IV4PoolManagerSwap.PoolKey memory) {
        return IV4PoolManagerSwap.PoolKey({currency0: address(0), currency1: token, fee: fee, tickSpacing: ts, hooks: hooks});
    }

    function _v4Leg(IV4PoolManagerSwap.PoolKey memory key) internal pure returns (U.Leg memory) {
        U.V4Hop[] memory h = new U.V4Hop[](1);
        h[0] = U.V4Hop({key: key, zeroForOne: true});
        return U.Leg({kind: 1, venue: POOL_MANAGER, tokenIn: WETH, tokenOut: key.currency1, data: abi.encode(h)});
    }

    function _bal(address t, address who) internal view returns (uint256) {
        return IERC20F(t).balanceOf(who);
    }

    /// Exact-output check: dry-run (state snapshot) gives `out`; the real swap with minAmountOut = out delivers exactly
    /// `out`, the fee to the live sink is exactly amountIn x the live rate, and the router ends empty.
    function _swapExact(U.UniversalSwapQuote memory q, bool toEth) internal returns (uint256 out, uint256 fee) {
        uint256 snap = vm.snapshotState();
        uint256 dry = _do(q, toEth);
        vm.revertToState(snap);
        q.minAmountOut = dry;
        address feeToken = q.feeToken;
        uint256 s0 = _bal(feeToken, address(PAYMENTS_SINK));
        uint256 o0 = toEth ? user.balance : _bal(q.tokenOut, user);
        out = _do(q, toEth);
        uint256 o1 = toEth ? user.balance : _bal(q.tokenOut, user);
        fee = _bal(feeToken, address(PAYMENTS_SINK)) - s0;
        assertEq(out, dry, "output equals the dry run");
        assertEq(o1 - o0, out, "user received exactly the output");
        assertEq(fee, q.amountIn * q.feeBps / 10_000, "exact fee to the payments sink");
        assertEq(_bal(WETH, address(sr)), 0, "router holds WETH");
        assertEq(_bal(USDG, address(sr)), 0, "router holds USDG");
        assertEq(_bal(q.tokenOut, address(sr)), 0, "router holds the output");
        assertEq(address(sr).balance, 0, "router holds ETH");
    }

    function _do(U.UniversalSwapQuote memory q, bool toEth) internal returns (uint256 out) {
        vm.prank(user);
        if (toEth) (out,) = sr.swapToEth(q);
        else (out,) = sr.swap(q, "");
    }

    function _skipUnless(bool ok) internal {
        if (!ok) vm.skip(true);
    }

    // ---------------------------------------------------------------- tests

    function test_deployment_matchesLiveState() public onlyFork {
        assertEq(sr.FEE_SINK(), address(PAYMENTS_SINK));
        assertEq(sr.FEE_PRODUCT(), PAYMENTS_PID);
        assertEq(PAYMENTS_SINK.PRODUCT_ID(), PAYMENTS_PID);
        FeeCollector.Product memory p = COLLECTOR.getProduct(PAYMENTS_PID);
        assertTrue(p.active && p.adapter == address(PAYMENTS_SINK), "live payments sink is the active adapter");
        assertEq(sr.currentFeeBps(WETH, USDG), FEE_CONFIG.feeBps(keccak256("SWAP_STANDARD")), "live standard rate");
        assertEq(sr.currentFeeBps(WETH, USDG), 30);
        assertTrue(sr.isVenue(SWAP_ROUTER02, 0) && sr.isVenue(POOL_MANAGER, 1) && sr.isVenue(V2_FACTORY, 4));
        assertTrue(sr.isVenue(PONS_V3_HOOK, 3) && sr.isVenue(PONS_V2_HOOK, 3) && sr.isVenue(sr.PONS_V2_VENUE(), 2));
        assertTrue(sr.hasRole(sr.DEFAULT_ADMIN_ROLE(), FOUNDER));
        assertFalse(sr.hasRole(sr.VENUE_MANAGER_ROLE(), FOUNDER), "no venue manager until granted");
    }

    /// ETH -> USDG on Uniswap v3: fee in WETH from the input; output equals QuoterV2 for the net amount.
    function test_v3_ethToUsdg_exactFee_matchesQuoter() public onlyFork {
        uint256 amt = 0.01 ether;
        U.UniversalSwapQuote memory q = _q(WETH, USDG, amt, U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: WETH, tokenOut: USDG, data: abi.encodePacked(WETH, uint24(500), USDG)}));
        uint256 fee = amt * 30 / 10_000;
        (uint256 expected,,,) = IQuoterV2F(QUOTER_V2).quoteExactInputSingle(IQuoterV2F.QuoteExactInputSingleParams(WETH, USDG, amt - fee, 500, 0));
        uint256 s0 = _bal(WETH, address(PAYMENTS_SINK));
        uint256 u0 = _bal(USDG, user);
        vm.prank(user);
        (uint256 out,) = sr.swap{value: amt}(q, "");
        assertEq(out, expected, "QuoterV2 output for amountIn - fee");
        assertEq(_bal(USDG, user) - u0, expected);
        assertEq(_bal(WETH, address(PAYMENTS_SINK)) - s0, fee, "0.30% of 0.01 ETH = 0.00003 WETH to the sink");
    }

    /// USDG -> ETH (native out, what the founder needs): fee in USDG from the input, ETH delivered.
    function test_v3_usdgToEth_native_exactFee() public onlyFork {
        U.UniversalSwapQuote memory buy = _q(WETH, USDG, 0.05 ether, U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: WETH, tokenOut: USDG, data: abi.encodePacked(WETH, uint24(500), USDG)}));
        vm.prank(user);
        sr.swap{value: 0.05 ether}(buy, "");
        uint256 amt = _bal(USDG, user) / 2;
        U.UniversalSwapQuote memory q = _q(USDG, WETH, amt, U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: USDG, tokenOut: WETH, data: abi.encodePacked(USDG, uint24(500), WETH)}));
        assertEq(q.feeToken, USDG);
        (uint256 out, uint256 fee) = _swapExact(q, true);
        assertGt(out, 0);
        assertEq(fee, amt * 30 / 10_000);
    }

    function test_v4_hookless_exactFee() public onlyFork {
        address t = vm.envOr("OMEGA_FORK_SR_V4_TOKEN", address(0x8EFb5cDcA417184FF9cD5E1C4949b66603E2D5C7));
        IV4PoolManagerSwap.PoolKey memory key = _v4Key(t, uint24(vm.envOr("OMEGA_FORK_SR_V4_FEE", uint256(100))), int24(int256(vm.envOr("OMEGA_FORK_SR_V4_TS", uint256(1)))), address(0));
        U.UniversalSwapQuote memory q = _q(WETH, t, 0.002 ether, _v4Leg(key));
        _skipUnless(_trades(q));
        _swapExact(q, false);
    }

    function test_v4_ponsV3Hook_exactFee() public onlyFork {
        address t = vm.envOr("OMEGA_FORK_SR_PONS3_TOKEN", address(0x25b7C0074Ce23c6977B4b7d537dE5c9c962CEEBF));
        U.UniversalSwapQuote memory q = _q(WETH, t, 0.002 ether, _v4Leg(_v4Key(t, 0, 200, PONS_V3_HOOK)));
        _skipUnless(_trades(q));
        _swapExact(q, false);
    }

    function test_v4_ponsV2Hook_graduated_exactFee() public onlyFork {
        address t = vm.envOr("OMEGA_FORK_SR_PONS2_TOKEN", address(0x5a26A63f9b33d67Dd1d0cf5D947A86222eB3ab3c));
        U.UniversalSwapQuote memory q = _q(WETH, t, 0.002 ether, _v4Leg(_v4Key(t, 0, 200, PONS_V2_HOOK)));
        _skipUnless(_trades(q));
        _swapExact(q, false);
    }

    function test_v2_exactFee() public onlyFork {
        address t = vm.envOr("OMEGA_FORK_SR_V2_TOKEN", address(0x8778978302474765A8301707C3835640de178606));
        address[] memory path = new address[](2);
        (path[0], path[1]) = (WETH, t);
        U.UniversalSwapQuote memory q = _q(WETH, t, 0.002 ether, U.Leg({kind: 4, venue: V2_FACTORY, tokenIn: WETH, tokenOut: t, data: abi.encode(path)}));
        _skipUnless(_trades(q));
        _swapExact(q, false);
    }

    function test_ponsCurve_viaRouterOwnVenue_exactFee() public onlyFork {
        address t = vm.envOr("OMEGA_FORK_SR_CURVE_TOKEN", address(0x62011B227ba49ff2BCc2d7a430FE45246A6fc5Eb));
        IPonsFactoryF.Launch memory l = IPonsFactoryF(PONS_V2_FACTORY).getLaunchedToken(t);
        _skipUnless(l.exists && l.phase == 0);
        U.UniversalSwapQuote memory q = _q(WETH, t, 0.001 ether, U.Leg({kind: 2, venue: sr.PONS_V2_VENUE(), tokenIn: WETH, tokenOut: t, data: abi.encode(l.curve)}));
        _skipUnless(_trades(q));
        _swapExact(q, false);
    }

    /// The existing Pons venue answers only the original adapter: the router must not (and cannot) use it.
    function test_existingPonsVenue_notUsable() public onlyFork {
        address old = 0x1728A467904525084b0759793DAA34ccf7793D20;
        assertFalse(sr.isVenue(old, 2));
    }

    /// Fees reach the live FeeCollector by `flush` (anyone), under the payments product; settlement then splits 40/50/10.
    /// On live state the split is still closed (the buyback reserve has no executor yet: ExecutorNotBound), so the fee
    /// waits safely in the FeeCollector. With an executor bound on the fork (founder impersonated, FORK-ONLY), the live
    /// RevenueRouter splits it exactly 40/50/10.
    function test_flush_intoLiveCollector_then_404010() public onlyFork {
        uint256 amt = 0.1 ether;
        U.UniversalSwapQuote memory q = _q(WETH, USDG, amt, U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: WETH, tokenOut: USDG, data: abi.encodePacked(WETH, uint24(500), USDG)}));
        vm.prank(user); // build the quote first: its view calls would use up the prank
        sr.swap{value: amt}(q, "");
        uint256 inSink = _bal(WETH, address(PAYMENTS_SINK));
        assertGe(inSink, amt * 30 / 10_000);
        uint256 c0 = _bal(WETH, address(COLLECTOR));
        vm.prank(makeAddr("anyone"));
        bytes32 key = PAYMENTS_SINK.flush(WETH);
        assertEq(_bal(WETH, address(COLLECTOR)) - c0, inSink, "whole sink balance deposited");
        assertEq(_bal(WETH, address(PAYMENTS_SINK)), 0);
        FeeCollector.Receipt memory rc = COLLECTOR.getReceipt(key);
        assertEq(rc.amount, inSink);
        assertEq(rc.productId, PAYMENTS_PID);
        assertEq(uint8(rc.status), uint8(FeeCollector.ReceiptStatus.Received));

        vm.warp(block.timestamp + REVENUE.SETTLEMENT_DELAY() + 1);
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = key;
        BuybackReserve reserve = BuybackReserve(payable(address(REVENUE.buybackReserve())));
        if (reserve.executor() == address(0)) {
            vm.expectRevert(BuybackReserve.ExecutorNotBound.selector);
            REVENUE.settle(WETH, keys);
            vm.prank(FOUNDER); // FORK-ONLY: stands in for the future buyback executor deployment
            reserve.bindExecutor(makeAddr("fork-executor"));
        }
        _settleAndCheck(keys, address(reserve), inSink);
    }

    function _settleAndCheck(bytes32[] memory keys, address reserve, uint256 inSink) internal {
        address dist = address(REVENUE.rewardDistributor());
        address team = address(REVENUE.teamTreasury());
        uint256[3] memory before = [_bal(WETH, reserve), _bal(WETH, dist), _bal(WETH, team)];
        RevenueRouter.Ledger memory l0 = REVENUE.ledger(WETH);
        REVENUE.settle(WETH, keys);
        (uint256 eb, uint256 er, uint256 et,) = REVENUE.splitOf(REVENUE.ledger(WETH).cumulativeSettled);
        uint256 gb = _bal(WETH, reserve) - before[0];
        uint256 gr = _bal(WETH, dist) - before[1];
        uint256 gt = _bal(WETH, team) - before[2];
        assertEq(gb, eb - l0.toBuyback, "40% buyback");
        assertEq(gr, er - l0.toRewards, "50% rewards");
        assertEq(gt, et - l0.toTeam, "10% team");
        assertApproxEqAbs(gb, inSink * 4000 / 10_000, 2);
        assertApproxEqAbs(gr, inSink * 5000 / 10_000, 2);
        assertApproxEqAbs(gt, inSink * 1000 / 10_000, 2);
    }

    function test_laterVenue_needsTwoDays_onLiveFork() public onlyFork {
        address nv = 0x1728A467904525084b0759793DAA34ccf7793D20; // any contract
        vm.startPrank(FOUNDER);
        sr.grantRole(sr.VENUE_MANAGER_ROLE(), FOUNDER);
        sr.proposeVenue(nv, 2);
        vm.stopPrank();
        vm.expectRevert();
        sr.enableVenue(nv);
        vm.warp(block.timestamp + 2 days);
        sr.enableVenue(nv);
        assertTrue(sr.isVenue(nv, 2));
    }

    function _trades(U.UniversalSwapQuote memory q) internal returns (bool ok) {
        uint256 snap = vm.snapshotState();
        vm.prank(user);
        try sr.swap(q, "") returns (uint256 out, bytes32) {
            ok = out > 0;
        } catch {
            ok = false;
        }
        vm.revertToState(snap);
    }
}
