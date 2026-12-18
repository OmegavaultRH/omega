// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DexFixture} from "./DexFixture.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {MockV3Router} from "./mocks/MockV3Router.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// Random direct / relayed swaps in both directions, retries of executed quotes, failing swaps
/// (minOut too high, expired), and nonce cancellations.
contract AdapterHandler is Test {
    OmegaSwapFeeAdapter internal adapter;
    MockV3Router internal r;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    address internal trader;
    uint256 internal traderPk;
    uint24 internal constant POOL_FEE = 500;

    uint256 public nonce = 1_000_000;
    OmegaSwapFeeAdapter.SwapQuote[] internal executed;
    bytes[] internal executedSigs;

    mapping(address => uint256) public ghostFees;
    mapping(address => uint256) public ghostPaidByTrader;
    uint256 public ghostReceipts;
    uint256 public doubleCollect;
    uint256 public failedSwaps;

    constructor(
        OmegaSwapFeeAdapter a,
        MockV3Router r_,
        MockERC20 w,
        MockERC20 u,
        address t,
        uint256 pk
    ) {
        adapter = a;
        r = r_;
        weth = w;
        usdc = u;
        trader = t;
        traderPk = pk;
    }

    function _q(bool wethIn, uint256 amountIn, uint256 minOut) internal returns (OmegaSwapFeeAdapter.SwapQuote memory q) {
        q.user = trader;
        q.router = address(r);
        q.tokenIn = wethIn ? address(weth) : address(usdc);
        q.tokenOut = wethIn ? address(usdc) : address(weth);
        q.poolFee = POOL_FEE;
        q.amountIn = amountIn;
        q.feeBps = adapter.FEE_BPS();
        q.feeAmount = adapter.quoteFee(amountIn);
        q.minAmountOut = minOut;
        q.recipient = trader;
        q.nonce = ++nonce;
        q.deadline = uint64(block.timestamp + 600);
    }

    function swap(bool wethIn, uint256 amount, bool relayed) external {
        amount = wethIn ? bound(amount, 1, 5e18) : bound(amount, 1, 10_000e6);
        OmegaSwapFeeAdapter.SwapQuote memory q = _q(wethIn, amount, 1); // RT-DEX-06: minOut must be > 0
        bytes memory sig;
        if (relayed) {
            (uint8 v, bytes32 rr, bytes32 s) = vm.sign(traderPk, adapter.quoteHash(q));
            sig = abi.encodePacked(rr, s, v);
            vm.prank(address(0xBEEF));
        } else {
            vm.prank(trader);
        }
        try adapter.swap(q, sig) {
            ghostFees[q.tokenIn] += q.feeAmount;
            ghostPaidByTrader[q.tokenIn] += q.amountIn;
            if (q.feeAmount != 0) ghostReceipts++;
            executed.push(q);
            executedSigs.push(sig);
        } catch {
            failedSwaps++; // e.g. output rounds to 0 in the mock pool
        }
    }

    function retryExecuted(uint256 i, bool relayed) external {
        if (executed.length == 0) return;
        i = bound(i, 0, executed.length - 1);
        OmegaSwapFeeAdapter.SwapQuote memory q = executed[i];
        bytes memory sig = executedSigs[i];
        if (relayed && sig.length == 65) vm.prank(address(0xBEEF));
        else vm.prank(trader);
        try adapter.swap(q, sig) {
            doubleCollect++;
        } catch {}
    }

    function failingSwap(bool wethIn, uint256 amount) external {
        amount = wethIn ? bound(amount, 1e15, 5e18) : bound(amount, 1e6, 10_000e6);
        OmegaSwapFeeAdapter.SwapQuote memory q = _q(wethIn, amount, type(uint128).max);
        vm.prank(trader);
        try adapter.swap(q, "") {
            doubleCollect++; // must never succeed
        } catch {
            failedSwaps++;
        }
    }

    function cancel() external {
        vm.prank(trader);
        adapter.cancelNonce(++nonce);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 1 hours));
    }
}

contract OmegaSwapFeeAdapterInvariantTest is DexFixture {
    AdapterHandler internal handler;
    uint256 internal traderWeth0;
    uint256 internal traderUsdc0;

    function setUp() public override {
        super.setUp();
        handler = new AdapterHandler(adapter, v3router, weth, usdc, trader, traderPk);
        traderWeth0 = weth.balanceOf(trader);
        traderUsdc0 = usdc.balanceOf(trader);
        targetContract(address(handler));
    }

    /// The adapter never holds user funds or open approvals after a call.
    function invariant_adapterHoldsNothing() public view {
        assertEq(weth.balanceOf(address(adapter)), 0);
        assertEq(usdc.balanceOf(address(adapter)), 0);
        assertEq(weth.allowance(address(adapter), address(v3router)), 0);
        assertEq(usdc.allowance(address(adapter), address(v3router)), 0);
        assertEq(weth.allowance(address(adapter), address(collector)), 0);
        assertEq(usdc.allowance(address(adapter), address(collector)), 0);
    }

    /// Every fee charged arrived in the FeeCollector exactly once, as one receipt per fee-bearing swap.
    function invariant_feeConservation() public view {
        assertEq(collector.totals(address(weth)).received, handler.ghostFees(address(weth)));
        assertEq(collector.totals(address(usdc)).received, handler.ghostFees(address(usdc)));
        assertEq(weth.balanceOf(address(collector)), handler.ghostFees(address(weth)));
        assertEq(usdc.balanceOf(address(collector)), handler.ghostFees(address(usdc)));
        assertEq(collector.receiptCount(), handler.ghostReceipts());
    }

    /// Guard against a vacuous campaign: every run must have executed fee-bearing swaps.
    function afterInvariant() external view {
        assertGt(handler.ghostReceipts(), 0);
    }

    function invariant_noDoubleCollectOrForbiddenSuccess() public view {
        assertEq(handler.doubleCollect(), 0);
    }

    /// The trader's input-token spend equals the gross amounts of executed swaps (nothing else was pulled).
    function invariant_traderChargedOnlyForExecutedSwaps() public view {
        uint256 wethOut = traderWeth0 + _received(address(weth)) - weth.balanceOf(trader);
        uint256 usdcOut = traderUsdc0 + _received(address(usdc)) - usdc.balanceOf(trader);
        assertEq(wethOut, handler.ghostPaidByTrader(address(weth)));
        assertEq(usdcOut, handler.ghostPaidByTrader(address(usdc)));
    }

    /// Output received by the trader in `token` = router's net outflow of `token` (router reserves change).
    function _received(address token) internal view returns (uint256) {
        uint256 seeded = token == address(weth) ? 1_000e18 : 3_000_000e6;
        uint256 paidIn = handler.ghostPaidByTrader(token) - handler.ghostFees(token);
        return seeded + paidIn - MockERC20(token).balanceOf(address(v3router));
    }
}
