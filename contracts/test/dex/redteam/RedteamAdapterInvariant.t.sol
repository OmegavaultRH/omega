// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DexFixture} from "../DexFixture.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {MockV3Router} from "../mocks/MockV3Router.sol";
import {MaliciousV3Router} from "../mocks/MaliciousV3Router.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// RED TEAM handler: everything the existing AdapterHandler does not try. Dust swaps (fee rounds to 0), swaps
/// to a third-party recipient, stray donations to the adapter, FeeCollector pause / product deactivation
/// toggles, a misbehaving router (random mode) on the allowlist, and permissionless settlement through the
/// REAL RevenueRouter into the 40/50/10 buckets.
contract RedteamDexHandler is Test {
    OmegaSwapFeeAdapter internal adapter;
    FeeCollector internal collector;
    RevenueRouter internal rrouter;
    MockV3Router internal honest;
    MaliciousV3Router internal mal;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    address internal trader;
    uint256 internal traderPk;
    address internal admin;
    address internal pauser;
    bytes32 internal product;
    address internal constant OTHER = address(0xB0B0);

    uint256 internal nonce = 5_000_000;
    bool public paused;
    bool public inactive;

    mapping(address => uint256) public ghostFees;
    mapping(address => uint256) public ghostDonated;
    mapping(address => uint256) public ghostReceipts;
    uint256 public ghostSuccess;
    uint256 public ghostDust;
    uint256 public ghostSettlements;
    uint256 public forbiddenSuccess; // swap succeeded while intake paused / product inactive / bad router
    mapping(address => bytes32[]) internal pendingKeys;
    mapping(bytes32 => uint256) internal keyTime;

    constructor(
        OmegaSwapFeeAdapter a,
        FeeCollector c,
        RevenueRouter rr,
        MockV3Router h,
        MaliciousV3Router m,
        MockERC20 w,
        MockERC20 u,
        address t,
        uint256 pk,
        address admin_,
        address pauser_,
        bytes32 product_
    ) {
        adapter = a;
        collector = c;
        rrouter = rr;
        honest = h;
        mal = m;
        weth = w;
        usdc = u;
        trader = t;
        traderPk = pk;
        admin = admin_;
        pauser = pauser_;
        product = product_;
    }

    function _q(bool wethIn, uint256 amountIn, address router, address recipient)
        internal
        returns (OmegaSwapFeeAdapter.SwapQuote memory q)
    {
        q.user = trader;
        q.router = router;
        q.tokenIn = wethIn ? address(weth) : address(usdc);
        q.tokenOut = wethIn ? address(usdc) : address(weth);
        q.poolFee = 500;
        q.amountIn = amountIn;
        q.feeBps = adapter.FEE_BPS();
        q.feeAmount = adapter.quoteFee(amountIn);
        q.minAmountOut = 1; // RT-DEX-06: the adapter now refuses 0
        q.recipient = recipient;
        q.nonce = ++nonce;
        q.deadline = uint64(block.timestamp + 600);
    }

    function _exec(OmegaSwapFeeAdapter.SwapQuote memory q, bool relayed) internal returns (bool ok) {
        bytes memory sig;
        if (relayed) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(traderPk, adapter.quoteHash(q));
            sig = abi.encodePacked(r, s, v);
            vm.prank(address(0xBEEF));
        } else {
            vm.prank(trader);
        }
        try adapter.swap(q, sig) returns (uint256, bytes32 rid) {
            ok = true;
            ghostSuccess++;
            if (paused || inactive) forbiddenSuccess++;
            if (q.feeAmount == 0) {
                ghostDust++;
            } else {
                ghostFees[q.tokenIn] += q.feeAmount;
                ghostReceipts[q.tokenIn]++;
                bytes32 key = collector.receiptKey(product, rid);
                pendingKeys[q.tokenIn].push(key);
                keyTime[key] = block.timestamp;
            }
        } catch {}
    }

    function swap(bool wethIn, uint256 amount, bool relayed, bool toOther) external {
        amount = wethIn ? bound(amount, 1, 5e18) : bound(amount, 1, 10_000e6);
        _exec(_q(wethIn, amount, address(honest), toOther ? OTHER : trader), relayed);
    }

    function dustSwap(bool wethIn, uint256 amount, bool relayed) external {
        amount = bound(amount, 1, 333);
        // output of a dust WETH->USDC trade rounds to 0 in the mock pool; USDC->WETH yields wei-level output
        _exec(_q(wethIn, amount, address(honest), trader), relayed);
    }

    function maliciousSwap(uint8 mode, bool wethIn, uint256 amount) external {
        mode = uint8(bound(mode, 1, 6)); // never Honest
        mal.setMode(MaliciousV3Router.Mode(mode));
        if (mode == uint8(MaliciousV3Router.Mode.Reenter) || mode == uint8(MaliciousV3Router.Mode.ReenterSwallow)) {
            mal.setReentry(adapter, _q(wethIn, 1e6, address(honest), trader));
        }
        amount = wethIn ? bound(amount, 1e15, 5e18) : bound(amount, 1e6, 10_000e6);
        bool ok = _exec(_q(wethIn, amount, address(mal), trader), false);
        // ReenterSwallow behaves honestly after the (failed) reentry; every other mode must revert.
        if (ok && mode != uint8(MaliciousV3Router.Mode.ReenterSwallow)) forbiddenSuccess++;
        if (mal.reentrySucceeded()) forbiddenSuccess++;
    }

    function donate(bool wethTok, uint256 amount) external {
        MockERC20 t = wethTok ? weth : usdc;
        amount = bound(amount, 1, 1e24);
        t.mint(address(adapter), amount);
        ghostDonated[address(t)] += amount;
    }

    function togglePause() external {
        vm.prank(pauser);
        if (paused) collector.unpause();
        else collector.pause();
        paused = !paused;
    }

    function toggleProduct() external {
        vm.prank(admin);
        collector.setProductActive(product, inactive);
        inactive = !inactive;
    }

    function settle(bool wethTok) external {
        address asset = wethTok ? address(weth) : address(usdc);
        bytes32[] storage ks = pendingKeys[asset];
        if (ks.length == 0) return;
        uint256 delay = rrouter.SETTLEMENT_DELAY();
        uint256 n;
        bytes32[] memory batch = new bytes32[](ks.length);
        for (uint256 i; i < ks.length; ++i) {
            if (keyTime[ks[i]] + delay <= block.timestamp) batch[n++] = ks[i];
        }
        if (n == 0) return;
        if (n > 256) n = 256;
        assembly {
            mstore(batch, n)
        }
        rrouter.settle(asset, batch);
        ghostSettlements++;
        // drop settled keys
        uint256 w;
        for (uint256 i; i < ks.length; ++i) {
            if (collector.getReceipt(ks[i]).status == FeeCollector.ReceiptStatus.Received) ks[w++] = ks[i];
        }
        while (ks.length > w) ks.pop();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 2 hours));
    }
}

contract RedteamAdapterInvariantTest is DexFixture {
    RedteamDexHandler internal h;
    MaliciousV3Router internal mal;

    function setUp() public override {
        super.setUp();
        mal = new MaliciousV3Router();
        weth.mint(address(mal), 1_000e18);
        usdc.mint(address(mal), 3_000_000e6);
        mal.seedPool(address(weth), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);
        _enableRouter(address(mal));
        weth.mint(trader, 10_000e18);
        usdc.mint(trader, 100_000_000e6);
        h = new RedteamDexHandler(
            adapter, collector, router, v3router, mal, weth, usdc, trader, traderPk, admin, pauser, DEX_SWAP
        );
        targetContract(address(h));
    }

    /// The adapter never keeps user funds: its balance is exactly what strangers donated; no open approvals.
    function invariant_RT_adapterHoldsOnlyDonations() public view {
        assertEq(weth.balanceOf(address(adapter)), h.ghostDonated(address(weth)));
        assertEq(usdc.balanceOf(address(adapter)), h.ghostDonated(address(usdc)));
        assertEq(weth.allowance(address(adapter), address(v3router)), 0);
        assertEq(usdc.allowance(address(adapter), address(v3router)), 0);
        assertEq(weth.allowance(address(adapter), address(mal)), 0);
        assertEq(usdc.allowance(address(adapter), address(mal)), 0);
        assertEq(weth.allowance(address(adapter), address(collector)), 0);
        assertEq(usdc.allowance(address(adapter), address(collector)), 0);
    }

    /// 100% of every fee reaches the FeeCollector, and from there only the RevenueRouter's exact 40/50/10.
    function invariant_RT_feeTo100PctCollectorThen_40_50_10() public view {
        _checkAsset(address(weth));
        _checkAsset(address(usdc));
    }

    function _checkAsset(address a) internal view {
        FeeCollector.AssetTotals memory t = collector.totals(a);
        assertEq(t.received, h.ghostFees(a), "received == fees charged");
        assertEq(t.refunded, 0, "no refunds on the swap path");
        assertEq(t.received, t.settled + t.pending, "conservation");
        assertEq(MockERC20(a).balanceOf(address(collector)), t.pending, "collector backs pending exactly");

        RevenueRouter.Ledger memory l = router.ledger(a);
        uint256 c = l.cumulativeSettled;
        assertEq(c, t.settled, "router settled == collector settled");
        assertEq(l.toBuyback, c * 4000 / 10_000);
        assertEq(l.toRewards, c * 5000 / 10_000);
        assertEq(l.toTeam, c * 1000 / 10_000);
        assertEq(MockERC20(a).balanceOf(address(reserve)), l.toBuyback, "40% buyback");
        assertEq(MockERC20(a).balanceOf(address(distributor)), l.toRewards, "50% rewards");
        assertEq(MockERC20(a).balanceOf(address(team)), l.toTeam, "10% team");
        assertEq(MockERC20(a).balanceOf(address(router)), c - l.toBuyback - l.toRewards - l.toTeam, "dust only");
    }

    function invariant_RT_noForbiddenSuccess() public view {
        assertEq(h.forbiddenSuccess(), 0);
    }

    /// Fixed sequence through the handler: proves every path (fee, dust, settle, malicious router) is live.
    function test_RT_handlerSequence_nonVacuous() public {
        h.swap(true, 1e18, false, true);
        h.swap(false, 5_000e6, true, false);
        h.dustSwap(false, 333, false);
        h.donate(true, 7e18);
        h.maliciousSwap(1, true, 1e18);
        h.maliciousSwap(4, true, 1e18); // ReenterSwallow
        h.warp(2 hours);
        h.settle(true);
        h.settle(false);
        assertEq(h.ghostSuccess(), 4); // swap, swap, dust, ReenterSwallow
        assertEq(h.ghostDust(), 1);
        assertEq(h.ghostSettlements(), 2);
        invariant_RT_adapterHoldsOnlyDonations();
        invariant_RT_feeTo100PctCollectorThen_40_50_10();
        invariant_RT_noForbiddenSuccess();
        h.togglePause();
        h.swap(true, 1e18, false, false);
        h.dustSwap(false, 100, false);
        h.togglePause();
        h.toggleProduct();
        h.dustSwap(false, 100, false);
        assertEq(h.ghostSuccess(), 4);
        invariant_RT_noForbiddenSuccess();
    }
}

