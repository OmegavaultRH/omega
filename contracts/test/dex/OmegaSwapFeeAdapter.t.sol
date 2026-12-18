// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DexFixture} from "./DexFixture.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {ReentrancyGuard} from "../../src/economics/lib/ReentrancyGuard.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MaliciousV3Router} from "./mocks/MaliciousV3Router.sol";
import {MockV3Router} from "./mocks/MockV3Router.sol";
import {IV3SwapRouterMinimal} from "../../src/dex/interfaces/IV3SwapRouterMinimal.sol";

contract OmegaSwapFeeAdapterTest is DexFixture {
    // ---------------------------------------------------------------- happy path + fee conservation

    function test_swap_direct_feeGoesToCollectorAsOneReceipt() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        uint256 expectedOut = v3router.quoteExactInputSingle(address(weth), address(usdc), POOL_FEE, q.amountIn - q.feeAmount);
        uint256 wBefore = weth.balanceOf(trader);
        uint256 uBefore = usdc.balanceOf(trader);
        uint256 countBefore = collector.receiptCount();

        vm.prank(trader);
        (uint256 out, bytes32 rid) = adapter.swap(q, "");

        assertEq(out, expectedOut);
        assertEq(q.feeAmount, 3e15); // 0.30% of 1 WETH
        assertEq(wBefore - weth.balanceOf(trader), 1e18);
        assertEq(usdc.balanceOf(trader) - uBefore, expectedOut);
        assertEq(collector.receiptCount(), countBefore + 1);

        FeeCollector.Receipt memory r = collector.getReceipt(collector.receiptKey(DEX_SWAP, rid));
        assertEq(uint8(r.status), uint8(FeeCollector.ReceiptStatus.Received));
        assertEq(r.asset, address(weth));
        assertEq(r.amount, q.feeAmount);
        assertEq(r.productId, DEX_SWAP);
        assertEq(collector.totals(address(weth)).pending, q.feeAmount);
        assertEq(weth.balanceOf(address(collector)), q.feeAmount);
        // adapter holds nothing, approvals are back to zero
        assertEq(weth.balanceOf(address(adapter)), 0);
        assertEq(usdc.balanceOf(address(adapter)), 0);
        assertEq(weth.allowance(address(adapter), address(v3router)), 0);
        assertEq(weth.allowance(address(adapter), address(collector)), 0);
    }

    function test_swap_relayedWithUserSignature() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(2e18);
        bytes memory sig = _sign(traderPk, q);
        vm.prank(relayer);
        (uint256 out,) = adapter.swap(q, sig);
        assertGt(out, 0);
        assertEq(weth.balanceOf(relayer), 0);
        assertEq(usdc.balanceOf(relayer), 0);
    }

    function test_receiptId_isDeterministic() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes32 qh = adapter.quoteHash(q);
        bytes32 expected = keccak256(abi.encode(adapter.RECEIPT_DOMAIN(), block.chainid, trader, q.nonce, qh));
        assertEq(adapter.computeReceiptId(trader, q.nonce, qh), expected);
        vm.prank(trader);
        (, bytes32 rid) = adapter.swap(q, "");
        assertEq(rid, expected);
    }

    function test_quoteHash_bindsChainId() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes32 h1 = adapter.quoteHash(q);
        vm.chainId(block.chainid + 1);
        assertTrue(adapter.quoteHash(q) != h1);
    }

    function test_feeSettlesThroughRealRevenueRouter_40_50_10() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(10e18); // fee 0.03 WETH
        vm.prank(trader);
        (, bytes32 rid) = adapter.swap(q, "");
        vm.warp(block.timestamp + SETTLEMENT_DELAY + 1);
        router.settle(address(weth), _one(collector.receiptKey(DEX_SWAP, rid)));
        uint256 fee = q.feeAmount;
        assertEq(weth.balanceOf(address(reserve)), fee * 4000 / 10_000);
        assertEq(weth.balanceOf(address(distributor)), fee * 5000 / 10_000);
        assertEq(weth.balanceOf(address(team)), fee * 1000 / 10_000);
        assertEq(collector.totals(address(weth)).settled, fee);
    }

    function testFuzz_feeConservation(uint256 amountIn) public {
        // Lower bound 1e13: smaller WETH inputs give 0 USDC out, which minOut = 1 (now mandatory, RT-DEX-06) refuses.
        // Zero-fee dust is covered separately in USDC->WETH, where dust still yields output.
        amountIn = bound(amountIn, 1e13, 50e18);
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(usdc), amountIn, 1);
        uint256 expectedFee = amountIn * FEE_BPS / 10_000;
        uint256 userBefore = weth.balanceOf(trader);
        uint256 routerBefore = weth.balanceOf(address(v3router));
        uint256 collBefore = weth.balanceOf(address(collector));
        uint256 countBefore = collector.receiptCount();

        vm.prank(trader);
        adapter.swap(q, "");

        uint256 paid = userBefore - weth.balanceOf(trader);
        uint256 toRouter = weth.balanceOf(address(v3router)) - routerBefore;
        uint256 toCollector = weth.balanceOf(address(collector)) - collBefore;
        assertEq(paid, amountIn);
        assertEq(toCollector, expectedFee);
        assertEq(toRouter, amountIn - expectedFee);
        assertEq(paid, toRouter + toCollector); // nothing created or lost
        assertEq(weth.balanceOf(address(adapter)), 0);
        assertEq(collector.receiptCount(), countBefore + (expectedFee == 0 ? 0 : 1));
    }

    function test_zeroFeeDust_createsNoReceipt() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(usdc), address(weth), 333, 1); // 333*30/1e4 = 0; USDC->WETH dust still yields output
        assertEq(q.feeAmount, 0);
        uint256 c = collector.receiptCount();
        vm.prank(trader);
        adapter.swap(q, "");
        assertEq(collector.receiptCount(), c);
    }

    // ---------------------------------------------------------------- retries never double-collect

    function test_retryAfterSuccess_reverts_noSecondReceipt() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes memory sig = _sign(traderPk, q);
        vm.prank(relayer);
        adapter.swap(q, sig);
        uint256 count = collector.receiptCount();
        uint256 bal = weth.balanceOf(trader);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.NonceAlreadyUsed.selector, trader, q.nonce));
        adapter.swap(q, sig);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.NonceAlreadyUsed.selector, trader, q.nonce));
        adapter.swap(q, "");

        assertEq(collector.receiptCount(), count);
        assertEq(weth.balanceOf(trader), bal);
    }

    function test_retryAfterFailure_collectsExactlyOnce() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        uint256 count = collector.receiptCount();
        uint256 bal = weth.balanceOf(trader);

        vm.prank(pauser);
        collector.pause(); // first attempt fails at fee intake → whole swap reverts
        vm.prank(trader);
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        adapter.swap(q, "");
        assertEq(weth.balanceOf(trader), bal);
        assertFalse(adapter.nonceUsed(trader, q.nonce));

        vm.prank(pauser);
        collector.unpause();
        vm.prank(trader);
        (, bytes32 rid) = adapter.swap(q, "");
        assertEq(collector.receiptCount(), count + 1);
        assertEq(bal - weth.balanceOf(trader), 1e18);
        assertEq(collector.getReceipt(collector.receiptKey(DEX_SWAP, rid)).amount, q.feeAmount);
    }

    function test_differentQuoteSameNonce_rejected() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        vm.prank(trader);
        adapter.swap(q, "");
        q.amountIn = 2e18;
        q.feeAmount = 6e15;
        q.minAmountOut = 0;
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.NonceAlreadyUsed.selector, trader, q.nonce));
        adapter.swap(q, "");
    }

    function test_cancelNonce_blocksSignedQuote() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes memory sig = _sign(traderPk, q);
        vm.prank(trader);
        adapter.cancelNonce(q.nonce);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.NonceAlreadyUsed.selector, trader, q.nonce));
        adapter.swap(q, sig);
    }

    // ---------------------------------------------------------------- minOut / deadline / fee / recipient

    function test_revert_minOut() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.minAmountOut = v3router.quoteExactInputSingle(address(weth), address(usdc), POOL_FEE, q.amountIn - q.feeAmount) + 1;
        vm.prank(trader);
        vm.expectRevert(bytes("Too little received"));
        adapter.swap(q, "");
    }

    function test_revert_deadline() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        vm.warp(q.deadline + 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.QuoteExpired.selector, q.deadline));
        adapter.swap(q, "");
    }

    function test_deadline_inclusive() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        vm.warp(q.deadline);
        vm.prank(trader);
        adapter.swap(q, "");
    }

    function test_revert_feeBpsOrAmountNotAsDisclosed() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.feeBps = 10;
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.FeeMismatch.selector, uint16(10), q.feeAmount, q.feeAmount));
        adapter.swap(q, "");

        q.feeBps = FEE_BPS;
        q.feeAmount += 1; // over-charging is refused too
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.FeeMismatch.selector, FEE_BPS, q.feeAmount, q.feeAmount - 1));
        adapter.swap(q, "");
    }

    function test_revert_badRecipients() public {
        address[6] memory bad = [address(0), address(1), address(2), address(adapter), address(v3router), address(collector)];
        for (uint256 i = 0; i < bad.length; ++i) {
            OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
            q.recipient = bad[i];
            vm.prank(trader);
            vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.InvalidRecipient.selector, bad[i]));
            adapter.swap(q, "");
        }
    }

    function test_recipientIsExactlyTheQuotedOne() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.recipient = bob;
        bytes memory sig = _sign(traderPk, q);
        vm.prank(relayer);
        (uint256 out,) = adapter.swap(q, sig);
        assertEq(usdc.balanceOf(bob), out);

        // a relayer cannot redirect: changing the recipient invalidates the signature
        OmegaSwapFeeAdapter.SwapQuote memory q2 = _wethToUsdc(1e18);
        bytes memory sig2 = _sign(traderPk, q2);
        q2.recipient = relayer;
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(q2, sig2);
    }

    // ---------------------------------------------------------------- signatures

    function test_revert_signatureByOtherKey() public {
        (, uint256 otherPk) = makeAddrAndKey("mallory");
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes memory sig = _sign(otherPk, q);
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(q, sig);
    }

    function test_revert_highS_and_malformedSignature() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(traderPk, adapter.quoteHash(q));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory malleated = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(q, malleated);

        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(q, abi.encodePacked(r, s)); // 64 bytes
    }

    // ---------------------------------------------------------------- router allowlist

    function test_routerAllowlist_timelockAndImmediateDisable() public {
        MockV3Router r2 = new MockV3Router();
        bytes32 role = adapter.ROUTER_MANAGER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, stranger));
        adapter.proposeRouter(address(r2));

        vm.prank(admin);
        adapter.proposeRouter(address(r2));
        uint64 eta = adapter.routerEta(address(r2));
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterTimelocked.selector, address(r2), eta));
        adapter.enableRouter(address(r2));
        vm.warp(eta);
        adapter.enableRouter(address(r2));
        assertTrue(adapter.routerEnabled(address(r2)));

        vm.prank(routerGuardian);
        adapter.disableRouter(address(r2));
        assertFalse(adapter.routerEnabled(address(r2)));

        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(r2);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterNotEnabled.selector, address(r2)));
        adapter.swap(q, "");
    }

    function test_guardianCanCancelProposal() public {
        MockV3Router r2 = new MockV3Router();
        vm.prank(admin);
        adapter.proposeRouter(address(r2));
        vm.prank(routerGuardian);
        adapter.cancelRouterProposal(address(r2));
        vm.warp(block.timestamp + ROUTER_DELAY);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterNotProposed.selector, address(r2)));
        adapter.enableRouter(address(r2));
    }

    function test_constructorBounds() public {
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.FeeBpsTooHigh.selector, uint16(101)));
        new OmegaSwapFeeAdapter(admin, collector, DEX_SWAP, 101, ROUTER_DELAY);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterDelayTooShort.selector, uint64(1 days)));
        new OmegaSwapFeeAdapter(admin, collector, DEX_SWAP, 30, 1 days);
    }

    function test_selectorMatchesSwapRouter02() public pure {
        assertEq(IV3SwapRouterMinimal.exactInputSingle.selector, bytes4(0x04e45aaf));
    }

    // ---------------------------------------------------------------- malicious router

    function _malicious(MaliciousV3Router.Mode mode) internal returns (MaliciousV3Router m) {
        m = new MaliciousV3Router();
        weth.mint(address(m), 1_000e18);
        usdc.mint(address(m), 3_000_000e6);
        m.seedPool(address(weth), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);
        m.setMode(mode);
        _enableRouter(address(m));
    }

    function _assertNothingMoved(uint256 wBefore, uint256 count) internal view {
        assertEq(weth.balanceOf(trader), wBefore);
        assertEq(collector.receiptCount(), count);
        assertEq(weth.balanceOf(address(adapter)), 0);
    }

    function test_maliciousRouter_reportsMoreThanSent() public {
        MaliciousV3Router m = _malicious(MaliciousV3Router.Mode.ReportMoreThanSent);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(m);
        uint256 w = weth.balanceOf(trader);
        uint256 c = collector.receiptCount();
        uint256 reported = m.quoteExactInputSingle(address(weth), address(usdc), POOL_FEE, q.amountIn - q.feeAmount);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.OutputMismatch.selector, reported, reported / 2));
        adapter.swap(q, "");
        _assertNothingMoved(w, c);
    }

    function test_maliciousRouter_returnsLessThanMin() public {
        // honest-looking report, but delivers to itself: recipient gets 0
        MaliciousV3Router m = _malicious(MaliciousV3Router.Mode.SendToSelf);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(m);
        uint256 reported = m.quoteExactInputSingle(address(weth), address(usdc), POOL_FEE, q.amountIn - q.feeAmount);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.OutputMismatch.selector, reported, 0));
        adapter.swap(q, "");
    }

    function test_maliciousRouter_pullsLess_leftoverRejected() public {
        MaliciousV3Router m = _malicious(MaliciousV3Router.Mode.PullLess);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(m);
        uint256 swapAmt = q.amountIn - q.feeAmount;
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterLeftInput.selector, q.feeAmount + swapAmt - swapAmt / 2));
        adapter.swap(q, "");
    }

    function test_maliciousRouter_cannotPullMoreThanExactApproval() public {
        MaliciousV3Router m = _malicious(MaliciousV3Router.Mode.PullMore);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(m);
        vm.prank(trader);
        vm.expectRevert(bytes("allowance"));
        adapter.swap(q, "");
    }

    function test_maliciousRouter_reentry_bubbles() public {
        MaliciousV3Router m = _malicious(MaliciousV3Router.Mode.Reenter);
        OmegaSwapFeeAdapter.SwapQuote memory inner = _wethToUsdc(1e18);
        inner.router = address(m);
        m.setReentry(adapter, inner);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(m);
        uint256 w = weth.balanceOf(trader);
        uint256 c = collector.receiptCount();
        vm.prank(trader);
        vm.expectRevert(ReentrancyGuard.Reentrancy.selector);
        adapter.swap(q, "");
        _assertNothingMoved(w, c);
    }

    function test_maliciousRouter_reentry_swallowed_noExtraCollection() public {
        MaliciousV3Router m = _malicious(MaliciousV3Router.Mode.ReenterSwallow);
        OmegaSwapFeeAdapter.SwapQuote memory inner = _wethToUsdc(1e18);
        inner.router = address(m);
        m.setReentry(adapter, inner);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(m);
        uint256 c = collector.receiptCount();
        vm.prank(trader);
        adapter.swap(q, "");
        assertFalse(m.reentrySucceeded());
        assertEq(collector.receiptCount(), c + 1);
        assertFalse(adapter.nonceUsed(trader, inner.nonce));
        assertEq(weth.balanceOf(address(adapter)), 0);
    }

    // ---------------------------------------------------------------- token policy

    function test_feeOnTransfer_cannotBeListed() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        vm.prank(admin);
        vm.expectRevert(
            abi.encodeWithSelector(AssetRegistry.UnsupportedTokenClass.selector, address(fot), AssetRegistry.TokenClass.FeeOnTransfer)
        );
        registry.listAsset(address(fot), AssetRegistry.TokenClass.FeeOnTransfer, 1);
    }

    function test_feeOnTransfer_unlisted_rejected() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(fot), address(usdc), 1e18, 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.TokenNotSupported.selector, address(fot)));
        adapter.swap(q, "");
    }

    function test_feeOnTransfer_misdeclaredAsStandard_inputRejectedAtRuntime() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100); // 1% tax
        vm.prank(admin);
        registry.listAsset(address(fot), AssetRegistry.TokenClass.StandardERC20, 1); // wrong declaration
        _seed(v3router, address(fot), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);
        fot.mint(trader, 10e18);
        vm.prank(trader);
        fot.approve(address(adapter), 10e18);
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(fot), address(usdc), 1e18, 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.InputTransferMismatch.selector, 1e18, 0.99e18));
        adapter.swap(q, "");
    }

    function test_feeOnTransfer_misdeclaredAsStandard_outputRejectedAtRuntime() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        vm.prank(admin);
        registry.listAsset(address(fot), AssetRegistry.TokenClass.StandardERC20, 1);
        _seed(v3router, address(weth), address(fot), POOL_FEE, 1_000e18, 1_000e18);
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(fot), 1e18, 1);
        uint256 reported = v3router.quoteExactInputSingle(address(weth), address(fot), POOL_FEE, q.amountIn - q.feeAmount);
        vm.prank(trader);
        vm.expectRevert(
            abi.encodeWithSelector(OmegaSwapFeeAdapter.OutputMismatch.selector, reported, reported - reported / 100)
        );
        adapter.swap(q, "");
    }

    function test_tokenPolicy_delistedOrNotFeeAsset() public {
        // output token not listed at all
        MockERC20 rando = new MockERC20("Random (test)", "RND", 18);
        _seed(v3router, address(weth), address(rando), POOL_FEE, 10e18, 10e18);
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(rando), 1e18, 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.TokenNotSupported.selector, address(rando)));
        adapter.swap(q, "");

        // input token listed but without FLAG_FEE_INPUT
        vm.prank(admin);
        registry.setFlags(address(weth), 2);
        q = _wethToUsdc(1e18);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.TokenNotSupported.selector, address(weth)));
        adapter.swap(q, "");

        // delisted
        vm.startPrank(admin);
        registry.setFlags(address(weth), 7);
        registry.delistAsset(address(usdc));
        vm.stopPrank();
        q = _wethToUsdc(1e18);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.TokenNotSupported.selector, address(usdc)));
        adapter.swap(q, "");
    }

    function test_revert_sameToken() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(weth), 1e18, 1);
        vm.prank(trader);
        vm.expectRevert(OmegaSwapFeeAdapter.InvalidTokens.selector);
        adapter.swap(q, "");
    }

    function test_unregisteredProduct_revertsAtCollector() public {
        vm.prank(admin);
        collector.setProductActive(DEX_SWAP, false);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, DEX_SWAP, address(adapter)));
        adapter.swap(q, "");
    }
}
