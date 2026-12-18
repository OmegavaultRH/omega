// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DexFixture} from "../DexFixture.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {ReentrancyGuard} from "../../../src/economics/lib/ReentrancyGuard.sol";
import {ReentrantERC20} from "../../../src/mocks/ReentrantERC20.sol";
import {RebasingERC20} from "../../../src/mocks/RebasingERC20.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MaliciousV3Router} from "../mocks/MaliciousV3Router.sol";
import {MockV3Router} from "../mocks/MockV3Router.sol";

/// @notice RED TEAM (DEX track) — adversarial PoCs against OmegaSwapFeeAdapter on the fee path.
///         All against the REAL economics contracts.
contract RedteamAdapterTest is DexFixture {
    address internal attacker = makeAddr("attacker");

    // ------------------------------------------------------------------ RT-DEX-01 (fixed)
    // Hypothesis: a swap whose fee rounds to 0 never calls FeeCollector.collect, so it ignores the
    // FeeCollector pause and product deactivation. The UI spec promises "Omega fee intake is paused; swaps
    // through Omega are unavailable", and ADR-003 §5.7 says the old adapter "keeps working until its product is
    // deactivated". Before the fix both swaps below succeeded.

    function test_RT_DEX_01_zeroFeeSwap_blockedWhileIntakePaused() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(usdc), 333, 1);
        assertEq(q.feeAmount, 0);
        vm.prank(pauser);
        collector.pause();
        vm.prank(trader);
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        adapter.swap(q, "");
        assertFalse(adapter.nonceUsed(trader, q.nonce));
    }

    function test_RT_DEX_01_zeroFeeSwap_blockedWhenProductDeactivated() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(usdc), 333, 1);
        vm.prank(admin);
        collector.setProductActive(DEX_SWAP, false);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, DEX_SWAP, address(adapter)));
        adapter.swap(q, "");
    }

    function test_RT_DEX_01_zeroFeeSwap_blockedWhenProductRepointed() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(usdc), 333, 1);
        vm.prank(admin);
        collector.registerProduct(DEX_SWAP, makeAddr("newAdapter"), bytes32(0));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, DEX_SWAP, address(adapter)));
        adapter.swap(q, "");
    }

    function test_RT_DEX_01_zeroFeeSwap_stillWorksWhenIntakeOpen() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(usdc), address(weth), 333, 1); // dust that still yields output
        uint256 c = collector.receiptCount();
        vm.prank(trader);
        adapter.swap(q, "");
        assertEq(collector.receiptCount(), c);
    }

    // ------------------------------------------------------------------ RT-DEX-02 (documented rounding)
    // Hypothesis: small trades round the fee to zero. Result: true only for amountIn <= floor((BPS-1)/FEE_BPS)
    // base units (333 at 30 bps). For every amountIn above that, fee >= 1 and is exactly floor(amountIn*bps/1e4).

    function testFuzz_RT_DEX_02_feeZeroOnlyBelowThreshold(uint256 amountIn) public view {
        amountIn = bound(amountIn, 1, type(uint128).max);
        uint256 fee = adapter.quoteFee(amountIn);
        uint256 threshold = (adapter.BPS() - 1) / FEE_BPS; // 333
        assertEq(threshold, 333);
        if (amountIn <= threshold) assertEq(fee, 0);
        else assertGe(fee, 1);
        assertEq(fee, amountIn * FEE_BPS / 10_000);
        // swapAmount is never 0, so SwapRouter02's CONTRACT_BALANCE sentinel (amountIn == 0) is unreachable
        assertGt(amountIn - fee, 0);
    }

    /// Splitting a trade into fee-free chunks: N swaps of 333 units each.
    function test_RT_DEX_02_splitIntoDust_costsMoreGasThanFeeSaved() public {
        uint256 gasStart = gasleft();
        for (uint256 i; i < 5; ++i) {
            OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(usdc), address(weth), 333, 1);
            vm.prank(trader);
            try adapter.swap(q, "") {} catch {}
        }
        uint256 gasPerSwap = (gasStart - gasleft()) / 5;
        // Saved fee per chunk is < 1 base unit (333 * 30 / 1e4 = 0.999). At ~0.02 gwei gas price a swap costs
        // ~gasPerSwap * 2e7 wei, i.e. far more than 1 unit of any token worth < ~1e-6 ETH per base unit.
        emit log_named_uint("gas per dust swap", gasPerSwap);
        assertGt(gasPerSwap, 50_000);
    }

    // ------------------------------------------------------------------ funds held by the adapter

    /// Stray tokens sent to the adapter stay there; no swap can move them and nobody can sweep them.
    function test_RT_strayTokens_cannotBeExtractedBySwap() public {
        weth.mint(address(adapter), 5e18);
        MaliciousV3Router mal = new MaliciousV3Router();
        weth.mint(address(mal), 1_000e18);
        usdc.mint(address(mal), 3_000_000e6);
        mal.seedPool(address(weth), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);
        _enableRouter(address(mal));

        // a router that tries to pull more than the exact approval (to grab the stray balance) fails
        mal.setMode(MaliciousV3Router.Mode.PullMore);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        q.router = address(mal);
        vm.prank(trader);
        vm.expectRevert();
        adapter.swap(q, "");

        // an honest swap leaves the stray balance exactly where it was
        q = _wethToUsdc(1e18);
        vm.prank(trader);
        adapter.swap(q, "");
        assertEq(weth.balanceOf(address(adapter)), 5e18);
        assertEq(weth.allowance(address(adapter), address(v3router)), 0);
    }

    /// The adapter refuses native ETH (no receive / fallback, swap is not payable).
    function test_RT_nativeEth_refused() public {
        vm.deal(attacker, 1 ether);
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        vm.prank(attacker);
        (bool ok,) = address(adapter).call{value: 1 ether}("");
        assertFalse(ok);
        vm.prank(trader);
        vm.deal(trader, 1 ether);
        (ok,) = address(adapter).call{value: 1}(abi.encodeCall(OmegaSwapFeeAdapter.swap, (q, "")));
        assertFalse(ok);
        assertEq(address(adapter).balance, 0);
    }

    // ------------------------------------------------------------------ spending other people's allowance

    function test_RT_attackerCannotSpendVictimAllowance() public {
        // trader has approved the adapter for type(uint256).max in the fixture
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(10e18);
        q.recipient = attacker;
        vm.prank(attacker);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(q, "");

        (, uint256 attackerPk) = makeAddrAndKey("attacker");
        bytes memory sig = _sign(attackerPk, q);
        vm.prank(attacker);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(q, sig);
    }

    function test_RT_relayerCannotAlterSignedFields() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes memory sig = _sign(traderPk, q);
        OmegaSwapFeeAdapter.SwapQuote memory t = q;
        t.minAmountOut = 0;
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(t, sig);
        t = q;
        t.recipient = relayer;
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(t, sig);
        t = q;
        t.poolFee = 3000;
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        adapter.swap(t, sig);
    }

    function test_RT_signatureNotReplayableOnSecondAdapter() public {
        bytes32 otherProduct = keccak256("omega.product.dex.swap.v3.other");
        OmegaSwapFeeAdapter other = new OmegaSwapFeeAdapter(admin, collector, otherProduct, FEE_BPS, ROUTER_DELAY);
        vm.startPrank(admin);
        collector.registerProduct(otherProduct, address(other), bytes32(0));
        other.grantRole(other.ROUTER_MANAGER_ROLE(), admin);
        other.proposeRouter(address(v3router));
        vm.stopPrank();
        vm.warp(block.timestamp + ROUTER_DELAY);
        other.enableRouter(address(v3router));
        vm.prank(trader);
        weth.approve(address(other), type(uint256).max);

        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        bytes memory sig = _sign(traderPk, q);
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.BadSignature.selector);
        other.swap(q, sig);
    }

    // ------------------------------------------------------------------ token hooks / reentrancy

    function _listStandard(address t) internal {
        vm.prank(admin);
        registry.listAsset(t, AssetRegistry.TokenClass.StandardERC20, 7);
    }

    /// A hook-bearing input token (mis-declared StandardERC20) re-enters swap() and collect() during the pull.
    function test_RT_reentrantTokenIn_cannotReenter() public {
        ReentrantERC20 rt = new ReentrantERC20();
        _listStandard(address(rt));
        rt.mint(address(v3router), 1_000e18);
        usdc.mint(address(v3router), 3_000_000e6);
        v3router.seedPool(address(rt), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);
        rt.mint(trader, 10e18);
        vm.prank(trader);
        rt.approve(address(adapter), type(uint256).max);

        OmegaSwapFeeAdapter.SwapQuote memory inner = _sq(address(rt), address(usdc), 1e18, 1);
        rt.arm(address(adapter), abi.encodeCall(OmegaSwapFeeAdapter.swap, (inner, "")));
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(rt), address(usdc), 1e18, 1);
        vm.prank(trader);
        adapter.swap(q, "");
        assertFalse(rt.lastCallSucceeded());
        assertEq(bytes4(rt.lastReturnData()), ReentrancyGuard.Reentrancy.selector);
        assertEq(collector.totals(address(rt)).received, q.feeAmount);
        assertEq(rt.balanceOf(address(adapter)), 0);

        // re-entering the collector directly: only the registered adapter may collect
        q = _sq(address(rt), address(usdc), 1e18, 1);
        rt.arm(address(collector), abi.encodeCall(FeeCollector.collect, (DEX_SWAP, bytes32(uint256(1)), address(rt), 1)));
        vm.prank(trader);
        adapter.swap(q, "");
        assertFalse(rt.lastCallSucceeded());
        assertEq(collector.totals(address(rt)).received, 2 * q.feeAmount);
    }

    /// A hook-bearing OUTPUT token calls back into the adapter while paying the recipient.
    function test_RT_reentrantTokenOut_cannotReenter() public {
        ReentrantERC20 rt = new ReentrantERC20();
        _listStandard(address(rt));
        rt.mint(address(v3router), 1_000e18);
        weth.mint(address(v3router), 1_000e18);
        v3router.seedPool(address(weth), address(rt), POOL_FEE, 1_000e18, 1_000e18);
        OmegaSwapFeeAdapter.SwapQuote memory inner = _wethToUsdc(1e18);
        rt.arm(address(adapter), abi.encodeCall(OmegaSwapFeeAdapter.swap, (inner, "")));
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(rt), 1e18, 1);
        vm.prank(trader);
        adapter.swap(q, "");
        assertEq(bytes4(rt.lastReturnData()), ReentrancyGuard.Reentrancy.selector);
        assertFalse(adapter.nonceUsed(trader, inner.nonce));
    }

    /// A rebasing token mis-declared as StandardERC20: after a rebase its transfers round in share units, so
    /// the exact input-delta check refuses the swap (fails closed, nothing charged). A stray balance in the
    /// adapter is never touched either way.
    function test_RT_rebasingToken_failsClosedAfterRebase() public {
        RebasingERC20 rb = new RebasingERC20();
        _listStandard(address(rb));
        rb.mint(address(v3router), 1_000e18);
        usdc.mint(address(v3router), 3_000_000e6);
        v3router.seedPool(address(rb), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);
        rb.mint(trader, 10e18);
        rb.mint(address(adapter), 1e18); // stray
        vm.prank(trader);
        rb.approve(address(adapter), type(uint256).max);

        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(rb), address(usdc), 1e18, 1);
        vm.prank(trader);
        adapter.swap(q, ""); // index 1.0: exact
        rb.rebase(3, 2);
        uint256 stray = rb.balanceOf(address(adapter));
        uint256 traderBal = rb.balanceOf(trader);
        q = _sq(address(rb), address(usdc), 1e18, 1);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.InputTransferMismatch.selector, 1e18, 1e18 - 1));
        adapter.swap(q, "");
        assertEq(rb.balanceOf(address(adapter)), stray);
        assertEq(rb.balanceOf(trader), traderBal);
    }

    // ------------------------------------------------------------------ caller-controlled protection (informational)

    /// RT-DEX-06 (fixed on-chain): minAmountOut = 0 and far-future deadlines are refused even when the user signed
    /// them. Before the fix this test asserted acceptance.
    function test_RT_DEX_06_zeroMinOutAndFarDeadline_refused() public {
        OmegaSwapFeeAdapter.SwapQuote memory q = _sq(address(weth), address(usdc), 1e18, 0);
        bytes memory sig = _sign(traderPk, q);
        vm.prank(relayer);
        vm.expectRevert(OmegaSwapFeeAdapter.NoSlippageProtection.selector);
        adapter.swap(q, sig);

        q = _sq(address(weth), address(usdc), 1e18, 1);
        q.deadline = type(uint64).max;
        sig = _sign(traderPk, q);
        uint64 cap = uint64(block.timestamp + adapter.MAX_QUOTE_LIFETIME());
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.DeadlineTooFar.selector, type(uint64).max, cap));
        adapter.swap(q, sig);

        q.deadline = cap; // exactly at the cap is fine
        sig = _sign(traderPk, q);
        vm.prank(relayer);
        (uint256 out,) = adapter.swap(q, sig);
        assertGt(out, 0);
    }
}
