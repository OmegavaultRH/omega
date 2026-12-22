// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../../economics/utils/EconomicsFixture.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {OmegaProtectedLPHook} from "../../../src/dex/v4/OmegaProtectedLPHook.sol";
import {OmegaProtectedLiquidityRouter} from "../../../src/dex/v4/OmegaProtectedLiquidityRouter.sol";
import {V4MinimalTypes, IPoolManagerMinimal} from "../../../src/dex/v4/V4MinimalTypes.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {BurnVerifier} from "../../../src/economics/BurnVerifier.sol";
import {IV3SwapRouterMinimal} from "../../../src/dex/interfaces/IV3SwapRouterMinimal.sol";
import {MockLOCK} from "../../../src/mocks/MockLOCK.sol";
import {MockVaultRegistry} from "../mocks/DexMocks.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
}

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

interface ISwapRouter02Extra {
    function multicall(bytes[] calldata data) external payable returns (bytes[] memory);
    function refundETH() external payable;
}

interface IPoolManagerReal {
    function initialize(V4MinimalTypes.PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
}

/// RED TEAM (DEX track) — READ-ONLY fork of Robinhood Chain 4663. Everything runs in the local EVM against
/// forked state; nothing is signed or broadcast. Opt-in: `OMEGA_FORK=1 forge test --match-contract Fork4663`.
/// The public RPC has no archive state (a block ~900 behind head already fails), so the fork is at `latest`.
contract RedteamFork4663Test is EconomicsFixture {
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address internal constant V4_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    uint24 internal constant POOL_FEE = 500;
    bytes32 internal constant DEX_SWAP = keccak256("omega.product.dex.swap.v3.fork");

    bool internal forked;
    OmegaSwapFeeAdapter internal adapter;
    address internal user;
    address internal attacker = makeAddr("attacker");
    uint256 internal n;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public override {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select("rh_mainnet", 4663);
        require(block.chainid == 4663, "not 4663");
        forked = true;
        lock = new MockLOCK();
        _deployEconomics(BurnVerifier.BurnMethod.SupplyReducingBurn);
        vm.startPrank(admin);
        registry.listAsset(WETH, AssetRegistry.TokenClass.StandardERC20, 7);
        registry.listAsset(USDG, AssetRegistry.TokenClass.StandardERC20, 7);
        adapter = new OmegaSwapFeeAdapter(admin, collector, DEX_SWAP, 30, 2 days);
        adapter.grantRole(adapter.ROUTER_MANAGER_ROLE(), admin);
        collector.registerProduct(DEX_SWAP, address(adapter), keccak256("fork"));
        adapter.proposeRouter(SWAP_ROUTER02);
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        adapter.enableRouter(SWAP_ROUTER02);

        user = makeAddr("user");
        deal(WETH, user, 10e18);
        deal(USDG, user, 10_000e6);
        vm.startPrank(user);
        IERC20F(WETH).approve(address(adapter), type(uint256).max);
        IERC20F(USDG).approve(address(adapter), type(uint256).max);
        vm.stopPrank();
    }

    function _quote(address tin, address tout, uint256 amountIn) internal returns (uint256 out) {
        (out,,,) = IQuoterV2(QUOTER_V2).quoteExactInputSingle(
            IQuoterV2.QuoteExactInputSingleParams(tin, tout, amountIn, POOL_FEE, 0)
        );
    }

    function _q(address tin, address tout, uint256 amountIn, uint256 minOut)
        internal
        returns (OmegaSwapFeeAdapter.SwapQuote memory q)
    {
        q.user = user;
        q.router = SWAP_ROUTER02;
        q.tokenIn = tin;
        q.tokenOut = tout;
        q.poolFee = POOL_FEE;
        q.amountIn = amountIn;
        q.feeBps = 30;
        q.feeAmount = amountIn * 30 / 10_000;
        q.minAmountOut = minOut;
        q.recipient = user;
        q.nonce = ++n;
        q.deadline = uint64(block.timestamp + 120);
    }

    function _assertClean() internal view {
        assertEq(IERC20F(WETH).balanceOf(address(adapter)), 0);
        assertEq(IERC20F(USDG).balanceOf(address(adapter)), 0);
        assertEq(IERC20F(WETH).allowance(address(adapter), SWAP_ROUTER02), 0);
        assertEq(IERC20F(USDG).allowance(address(adapter), SWAP_ROUTER02), 0);
        assertEq(IERC20F(WETH).allowance(address(adapter), address(collector)), 0);
        assertEq(IERC20F(USDG).allowance(address(adapter), address(collector)), 0);
    }

    /// Real SwapRouter02 + real WETH/USDG 0.05% pool: output equals QuoterV2 on the net amount, the fee lands in
    /// the FeeCollector, the adapter keeps nothing, and settlement splits exactly 40/50/10.
    function test_fork_wethToUsdg_realRouter_feeAndSplit() public onlyFork {
        uint256 amountIn = 0.01e18;
        OmegaSwapFeeAdapter.SwapQuote memory q = _q(WETH, USDG, amountIn, 0);
        uint256 expected = _quote(WETH, USDG, amountIn - q.feeAmount);
        q.minAmountOut = expected;
        uint256 u0 = IERC20F(USDG).balanceOf(user);
        vm.prank(user);
        (uint256 out, bytes32 rid) = adapter.swap(q, "");
        assertEq(out, expected, "adapter output == QuoterV2(net)");
        assertEq(IERC20F(USDG).balanceOf(user) - u0, out);
        assertEq(IERC20F(WETH).balanceOf(address(collector)), q.feeAmount);
        _assertClean();
        emit log_named_uint("fork block", block.number);
        emit log_named_uint("USDG out for 0.01 WETH gross", out);

        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = collector.receiptKey(DEX_SWAP, rid);
        router.settle(WETH, keys);
        assertEq(IERC20F(WETH).balanceOf(address(reserve)), q.feeAmount * 4000 / 10_000);
        assertEq(IERC20F(WETH).balanceOf(address(distributor)), q.feeAmount * 5000 / 10_000);
        assertEq(IERC20F(WETH).balanceOf(address(team)), q.feeAmount * 1000 / 10_000);
    }

    function test_fork_usdgToWeth_realRouter() public onlyFork {
        OmegaSwapFeeAdapter.SwapQuote memory q = _q(USDG, WETH, 100e6, 0);
        uint256 expected = _quote(USDG, WETH, q.amountIn - q.feeAmount);
        q.minAmountOut = expected;
        vm.prank(user);
        (uint256 out,) = adapter.swap(q, "");
        assertEq(out, expected);
        assertEq(IERC20F(USDG).balanceOf(address(collector)), q.feeAmount);
        _assertClean();
    }

    /// The real router's "Too little received" is reached before the adapter's own check; nothing is charged.
    function test_fork_minOutEnforcedByRealRouter() public onlyFork {
        OmegaSwapFeeAdapter.SwapQuote memory q = _q(WETH, USDG, 0.01e18, 0);
        q.minAmountOut = _quote(WETH, USDG, q.amountIn - q.feeAmount) + 1;
        uint256 w0 = IERC20F(WETH).balanceOf(user);
        vm.prank(user);
        vm.expectRevert(bytes("Too little received"));
        adapter.swap(q, "");
        assertEq(IERC20F(WETH).balanceOf(user), w0);
    }

    /// RT-DEX-08. Hypothesis: SwapRouter02 pays a WETH input from its OWN ETH balance when it holds enough
    /// (PeripheryPayments.pay), instead of pulling from the adapter. Anyone can park ETH in the router
    /// (payable multicall with no calls) and anyone can take it back (refundETH). Result: every WETH-input swap
    /// through the adapter with net amount <= router ETH balance reverts with RouterLeftInput (fails closed,
    /// nothing charged); an attacker who controls ordering can do this at ~zero cost (park, then refundETH).
    function test_fork_RT_DEX_08_routerEthBalance_griefsWethInputSwaps() public onlyFork {
        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        ISwapRouter02Extra(SWAP_ROUTER02).multicall{value: 1 ether}(new bytes[](0));
        assertEq(SWAP_ROUTER02.balance, 1 ether);

        OmegaSwapFeeAdapter.SwapQuote memory q = _q(WETH, USDG, 0.01e18, 0);
        uint256 w0 = IERC20F(WETH).balanceOf(user);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterLeftInput.selector, q.amountIn));
        adapter.swap(q, "");
        assertEq(IERC20F(WETH).balanceOf(user), w0, "nothing charged");

        // USDG-input swaps are unaffected
        OmegaSwapFeeAdapter.SwapQuote memory q2 = _q(USDG, WETH, 10e6, 0);
        vm.prank(user);
        adapter.swap(q2, "");

        // the attacker recovers the ETH; afterwards WETH-input swaps work again
        vm.prank(attacker);
        ISwapRouter02Extra(SWAP_ROUTER02).refundETH();
        assertEq(attacker.balance, 1 ether);
        vm.prank(user);
        adapter.swap(q, "");
        _assertClean();
    }

    /// Fee bypass by calling the router directly is always possible (Omega is an optional front end, not a
    /// gate): the same swap without the adapter pays no Omega fee. Informational (RT-DEX-09).
    function test_fork_RT_DEX_09_directRouterCall_paysNoOmegaFee() public onlyFork {
        uint256 c0 = collector.receiptCount();
        vm.startPrank(user);
        IERC20F(WETH).approve(SWAP_ROUTER02, 0.01e18);
        uint256 out = IV3SwapRouterMinimal(SWAP_ROUTER02).exactInputSingle(
            IV3SwapRouterMinimal.ExactInputSingleParams(WETH, USDG, POOL_FEE, user, 0.01e18, 0, 0)
        );
        vm.stopPrank();
        assertGt(out, 0);
        assertEq(collector.receiptCount(), c0);
    }

    // ------------------------------------------------------------------ v4 hook PoC against the REAL PoolManager

    function _deployHook(OmegaProtectedLiquidityRouter r, MockVaultRegistry vr) internal returns (address h) {
        h = address(uint160(0x0E6A << 144) | uint160(0x2A00));
        deployCodeTo(
            "OmegaProtectedLPHook.sol:OmegaProtectedLPHook", abi.encode(V4_POOL_MANAGER, address(r), address(vr)), h
        );
    }

    function _sorted() internal pure returns (address a, address b) {
        (a, b) = WETH < USDG ? (WETH, USDG) : (USDG, WETH);
    }

    /// The deployed v4 PoolManager accepts the hook's address bits and beforeInitialize ABI (selectors and
    /// flag layout recalled from docs are therefore right), and the RT-DEX-07 dynamic-fee guard fires there too.
    function test_fork_v4_realPoolManager_acceptsHookBitsAndAbi() public onlyFork {
        OmegaProtectedLiquidityRouter r = new OmegaProtectedLiquidityRouter(IPoolManagerMinimal(V4_POOL_MANAGER));
        MockVaultRegistry vr = new MockVaultRegistry();
        address h = _deployHook(r, vr);
        (address a, address b) = _sorted();
        V4MinimalTypes.PoolKey memory k = V4MinimalTypes.PoolKey(a, b, 3000, 60, h);
        IPoolManagerReal(V4_POOL_MANAGER).initialize(k, 79228162514264337593543950336); // price 1.0

        k.fee = V4MinimalTypes.DYNAMIC_FEE_FLAG;
        vm.expectRevert(); // v4 wraps the hook's DynamicFeeUnsupported in WrappedError
        IPoolManagerReal(V4_POOL_MANAGER).initialize(k, 79228162514264337593543950336);
    }

    /// The PoC router decodes modifyLiquidity's return as two int256, while v4 returns packed BalanceDeltas
    /// (ADR-003 §7). Against the real PoolManager an add therefore fails closed (reverts) instead of mis-paying.
    function test_fork_v4_pocRouter_failsClosedOnRealBalanceDelta() public onlyFork {
        OmegaProtectedLiquidityRouter r = new OmegaProtectedLiquidityRouter(IPoolManagerMinimal(V4_POOL_MANAGER));
        MockVaultRegistry vr = new MockVaultRegistry();
        address h = _deployHook(r, vr);
        (address a, address b) = _sorted();
        V4MinimalTypes.PoolKey memory k = V4MinimalTypes.PoolKey(a, b, 3000, 60, h);
        IPoolManagerReal(V4_POOL_MANAGER).initialize(k, 79228162514264337593543950336);

        address vault = makeAddr("vault");
        vr.set(vault, true);
        deal(WETH, vault, 1e18);
        deal(USDG, vault, 1_000e6);
        vm.startPrank(vault);
        IERC20F(WETH).approve(address(r), 1e18);
        IERC20F(USDG).approve(address(r), 1_000e6);
        uint256 w0 = IERC20F(WETH).balanceOf(vault);
        // observed: SlippageExceeded(~1.0e46, 1e18): the packed delta read as one int256
        vm.expectPartialRevert(OmegaProtectedLiquidityRouter.SlippageExceeded.selector);
        r.addLiquidity(k, -600, 600, 1e9, 1e18, 1_000e6, uint64(block.timestamp));
        vm.stopPrank();
        assertEq(IERC20F(WETH).balanceOf(vault), w0);
    }
}
