// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {MockV3OraclePool} from "../../src/mocks/MockV3OraclePool.sol";
import {V3TwapOracle} from "../../src/economics/lib/V3TwapOracle.sol";
import {noInitialConfig} from "../../src/economics/lib/BuybackInit.sol";

/// Constructor-time configuration (public in the deployment transaction), routed markets (input -> mid -> $LOCK) and
/// the fee-net TWAP floor added for the go-live (docs/economics/go-live.md).
contract BuybackGoLiveTest is EconomicsFixture {
    address internal g = makeAddr("init-guardian");
    address internal mm = makeAddr("init-manager");
    address internal k = makeAddr("init-keeper");

    function _init(BuybackExecutor.InitialMarket[] memory ms, BuybackExecutor.InitialCap[] memory cs)
        internal
        view
        returns (BuybackExecutor.InitialConfig memory c)
    {
        c.guardian = g;
        c.marketManager = mm;
        c.keeper = k;
        c.markets = ms;
        c.caps = cs;
    }

    function _new(BuybackExecutor.InitialConfig memory c) internal returns (BuybackExecutor) {
        return new BuybackExecutor(admin, registry, reserve, burnVerifier, address(lock), 100, address(v3Factory), address(weth), 2 days, c);
    }

    function test_constructor_setsRolesMarketsAndCaps_withoutDelay() public {
        BuybackExecutor.InitialMarket[] memory ms = new BuybackExecutor.InitialMarket[](2);
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(usdcPool), address(0), 0);
        ms[1] = BuybackExecutor.InitialMarket(address(market), NATIVE, address(wethPool), address(0), 1800);
        BuybackExecutor.InitialCap[] memory cs = new BuybackExecutor.InitialCap[](2);
        cs[0] = BuybackExecutor.InitialCap(address(usdc), 1e9);
        cs[1] = BuybackExecutor.InitialCap(NATIVE, 1 ether);
        BuybackExecutor e = _new(_init(ms, cs));
        assertTrue(e.hasRole(e.BUYBACK_GUARDIAN_ROLE(), g) && e.guardianCount() == 1);
        assertTrue(e.hasRole(e.MARKET_MANAGER_ROLE(), mm));
        assertTrue(e.hasRole(e.KEEPER_ROLE(), k));
        assertTrue(e.hasRole(bytes32(0), admin));
        (address p, uint32 w, address hop) = e.markets(address(market), address(usdc));
        assertEq(p, address(usdcPool));
        assertEq(w, 30 minutes, "window 0 = default");
        assertEq(hop, address(0));
        assertEq(e.marketCount(address(market)), 2);
        assertEq(e.maxBatchIn(address(usdc)), 1e9);
        assertEq(e.maxBatchIn(NATIVE), 1 ether);
        // Later changes still wait: a keeper grant is never instant.
        bytes32 keeperRole = e.KEEPER_ROLE();
        address other = makeAddr("x");
        vm.prank(admin);
        vm.expectRevert(BuybackExecutor.KeeperGrantIsDelayed.selector);
        e.grantRole(keeperRole, other);
    }

    function test_constructor_validatesMarketsAndCaps() public {
        BuybackExecutor.InitialMarket[] memory ms = new BuybackExecutor.InitialMarket[](1);
        BuybackExecutor.InitialCap[] memory none = new BuybackExecutor.InitialCap[](0);
        // Wrong pair (the WETH pool for a USDC market).
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(wethPool), address(0), 0);
        vm.expectRevert();
        _new(_init(ms, none));
        // A pool the factory does not know.
        MockV3OraclePool rogue = new MockV3OraclePool(address(usdc), address(lock), 3000, 0, uint32(block.timestamp - 1 days), 100);
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(rogue), address(0), 0);
        address canonical = v3Factory.getPool(address(usdc), address(lock), 3000);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.PoolNotCanonical.selector, address(rogue), canonical));
        _new(_init(ms, none));
        // Window out of bounds.
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(usdcPool), address(0), 60);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.InvalidTwapWindow.selector, uint32(60)));
        _new(_init(ms, none));
        // Zero cap refused.
        BuybackExecutor.InitialCap[] memory cs = new BuybackExecutor.InitialCap[](1);
        cs[0] = BuybackExecutor.InitialCap(address(usdc), 0);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ZeroCap.selector, address(usdc)));
        _new(_init(new BuybackExecutor.InitialMarket[](0), cs));
        // An empty config deploys like before (no roles but the admin).
        BuybackExecutor e = _new(noInitialConfig());
        assertEq(e.guardianCount(), 0);
    }

    /// Routed market: input -> mid (hop pool) -> $LOCK (pool). TWAP chains both pools, each net of its fee.
    function test_routedMarket_twapChainsBothPools_netOfFees() public {
        // Hop pool usdc/weth at tick t1, $LOCK pool = the fixture's weth pool.
        int24 t1 = address(usdc) < address(weth) ? int24(10_000) : int24(-10_000);
        MockV3OraclePool hop = new MockV3OraclePool(address(usdc), address(weth), 500, t1, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(usdc), address(weth), 500, address(hop));
        BuybackExecutor.InitialMarket[] memory ms = new BuybackExecutor.InitialMarket[](1);
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(wethPool), address(hop), 1800);
        BuybackExecutor e = _new(_init(ms, new BuybackExecutor.InitialCap[](0)));
        (, , address h) = e.markets(address(market), address(usdc));
        assertEq(h, address(hop));
        uint256 amountIn = 1e6;
        uint256 mid = V3TwapOracle.quoteAtTick(t1, uint128(amountIn), address(usdc), address(weth)) * (1e6 - 500) / 1e6;
        uint256 out = V3TwapOracle.quoteAtTick(_marketTick(address(weth)), uint128(mid), address(weth), address(lock)) * (1e6 - wethPool.fee()) / 1e6;
        (uint256 twapOut, uint256 floor) = e.twapFloor(address(market), address(usdc), amountIn);
        assertEq(twapOut, out, "chained TWAP, net of both fees");
        assertEq(floor, out * 9_900 / 10_000);
    }

    function test_routedMarket_rejectsWrongHop() public {
        // Hop pool that does not connect the input to the $LOCK pool's other token.
        MockV3OraclePool bad = new MockV3OraclePool(address(usdc), address(lock), 500, 0, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(usdc), address(lock), 500, address(bad));
        BuybackExecutor.InitialMarket[] memory ms = new BuybackExecutor.InitialMarket[](1);
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(wethPool), address(bad), 1800);
        vm.expectRevert();
        _new(_init(ms, new BuybackExecutor.InitialCap[](0)));
        // Mid equal to the input is refused (that is a direct market).
        ms[0] = BuybackExecutor.InitialMarket(address(market), address(usdc), address(usdcPool), address(bad), 1800);
        vm.expectRevert();
        _new(_init(ms, new BuybackExecutor.InitialCap[](0)));
    }

    function test_routedMarket_delayedPath() public {
        int24 t1 = 0;
        MockV3OraclePool hop = new MockV3OraclePool(address(usdc), address(weth), 500, t1, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(address(usdc), address(weth), 500, address(hop));
        vm.startPrank(admin);
        executor.scheduleRoutedMarket(address(market), address(usdc), address(wethPool), address(hop), 1800);
        vm.expectRevert();
        executor.executeRoutedMarket(address(market), address(usdc), address(wethPool), address(hop), 1800);
        vm.warp(block.timestamp + 2 days);
        executor.executeRoutedMarket(address(market), address(usdc), address(wethPool), address(hop), 1800);
        vm.stopPrank();
        (address p,, address h) = executor.markets(address(market), address(usdc));
        assertEq(p, address(wethPool));
        assertEq(h, address(hop));
    }
}
