// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {MockV3Router} from "./mocks/MockV3Router.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// @notice Deploys the REAL economics contracts (EconomicsFixture) plus the DEX fee adapter and a mock
///         SwapRouter02. Product id for DEX swaps is distinct from the economics fixture's generic SWAP id.
abstract contract DexFixture is EconomicsFixture {
    bytes32 internal constant DEX_SWAP = keccak256("omega.product.dex.swap.v3.local");
    uint16 internal constant FEE_BPS = 30; // 0.30% — PoC value only, not an approved price
    uint64 internal constant ROUTER_DELAY = 2 days;
    uint24 internal constant POOL_FEE = 500;

    OmegaSwapFeeAdapter internal adapter;
    MockV3Router internal v3router;

    address internal trader;
    uint256 internal traderPk;
    address internal relayer = makeAddr("relayer");
    address internal routerGuardian = makeAddr("routerGuardian");

    uint256 internal nonceCounter;

    function setUp() public virtual override {
        super.setUp();
        (trader, traderPk) = makeAddrAndKey("trader");

        v3router = new MockV3Router();
        _seed(v3router, address(weth), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);

        adapter = new OmegaSwapFeeAdapter(admin, collector, DEX_SWAP, FEE_BPS, ROUTER_DELAY);
        vm.startPrank(admin);
        adapter.grantRole(adapter.ROUTER_MANAGER_ROLE(), admin);
        adapter.grantRole(adapter.ROUTER_GUARDIAN_ROLE(), routerGuardian);
        collector.registerProduct(DEX_SWAP, address(adapter), keccak256("dex swap fee methodology v0 (local)"));
        vm.stopPrank();
        _enableRouter(address(v3router));

        weth.mint(trader, 100e18);
        usdc.mint(trader, 1_000_000e6);
        vm.startPrank(trader);
        weth.approve(address(adapter), type(uint256).max);
        usdc.approve(address(adapter), type(uint256).max);
        vm.stopPrank();
    }

    function _seed(MockV3Router r, address a, address b, uint24 fee, uint256 amtA, uint256 amtB) internal {
        MockERC20(a).mint(address(r), amtA);
        MockERC20(b).mint(address(r), amtB);
        r.seedPool(a, b, fee, amtA, amtB);
    }

    function _enableRouter(address r) internal {
        vm.prank(admin);
        adapter.proposeRouter(r);
        vm.warp(block.timestamp + ROUTER_DELAY);
        adapter.enableRouter(r);
    }

    function _sq(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut)
        internal
        returns (OmegaSwapFeeAdapter.SwapQuote memory q)
    {
        q.user = trader;
        q.router = address(v3router);
        q.tokenIn = tokenIn;
        q.tokenOut = tokenOut;
        q.poolFee = POOL_FEE;
        q.amountIn = amountIn;
        q.feeBps = FEE_BPS;
        q.feeAmount = amountIn * FEE_BPS / 10_000;
        q.minAmountOut = minOut;
        q.recipient = trader;
        q.nonce = ++nonceCounter;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function _wethToUsdc(uint256 amountIn) internal returns (OmegaSwapFeeAdapter.SwapQuote memory q) {
        uint256 fee = amountIn * FEE_BPS / 10_000;
        uint256 expected = v3router.quoteExactInputSingle(address(weth), address(usdc), POOL_FEE, amountIn - fee);
        q = _sq(address(weth), address(usdc), amountIn, expected * 99 / 100);
    }

    function _sign(uint256 pk, OmegaSwapFeeAdapter.SwapQuote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, adapter.quoteHash(q));
        return abi.encodePacked(r, s, v);
    }
}
