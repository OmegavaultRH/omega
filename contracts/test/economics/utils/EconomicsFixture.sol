// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Economics} from "../../../src/economics/lib/Economics.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../../src/economics/BurnVerifier.sol";
import {RewardDistributor} from "../../../src/economics/RewardDistributor.sol";
import {TeamTreasuryLedger} from "../../../src/economics/TeamTreasuryLedger.sol";
import {IAllocationSink} from "../../../src/economics/interfaces/IAllocationSink.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockLOCK} from "../../../src/mocks/MockLOCK.sol";
import {MockMarketAdapter} from "../../../src/mocks/MockMarketAdapter.sol";
import {MockV3OraclePool, MockV3OracleFactory} from "../../../src/mocks/MockV3OraclePool.sol";
import {MerkleHelper} from "./MerkleHelper.sol";
import {noInitialConfig} from "../../../src/economics/lib/BuybackInit.sol";

abstract contract EconomicsFixture is Test {
    // Monday 2025-08-04T00:00:00Z — an epoch boundary.
    uint256 internal constant T0 = 1_754_265_600;
    uint256 internal constant SETTLEMENT_DELAY = 1 hours;
    uint256 internal constant CHALLENGE_WINDOW = 2 days;
    uint256 internal constant TEAM_TIMELOCK = 3 days;
    uint256 internal constant MAX_SLIPPAGE = 300; // 3%
    // Buyback config delay and reference pools (red-team RT-06/RT-07).
    uint256 internal constant BUYBACK_CONFIG_DELAY = 2 days;
    uint32 internal constant BUYBACK_TWAP_WINDOW = 30 minutes;
    uint24 internal constant BUYBACK_POOL_FEE = 3000;
    // 1.0001^6931 = 1.99983...: the reference price is just under the mock market's 2 LOCK per input unit.
    int24 internal constant BUYBACK_MARKET_TICK = 6931;
    // Proposed default epoch config (docs/reward-policy.md): UTC weekly, Monday 00:00.
    uint256 internal constant EPOCH_ORIGIN = 345_600;
    uint256 internal constant EPOCH_LENGTH = 7 days;
    address internal constant NATIVE = Economics.NATIVE;

    bytes32 internal constant SWAP = keccak256("omega.product.swap");
    bytes32 internal constant BRIDGE = keccak256("omega.product.bridge");

    address internal admin = makeAddr("admin");
    address internal keeper = makeAddr("keeper");
    address internal publisher = makeAddr("publisher");
    address internal guardian = makeAddr("guardian");
    address internal buybackGuardian = makeAddr("buybackGuardian");
    address internal policyAdmin = makeAddr("policyAdmin");
    address internal teamOperator = makeAddr("teamOperator");
    address internal pauser = makeAddr("pauser");
    address internal swapAdapter = makeAddr("swapAdapter");
    address internal bridgeAdapter = makeAddr("bridgeAdapter");
    address internal teamWallet = makeAddr("teamWallet");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal stranger = makeAddr("stranger");

    AssetRegistry internal registry;
    FeeCollector internal collector;
    RevenueRouter internal router;
    BuybackReserve internal reserve;
    BuybackExecutor internal executor;
    BurnVerifier internal burnVerifier;
    RewardDistributor internal distributor;
    TeamTreasuryLedger internal team;

    MockERC20 internal usdc;
    MockERC20 internal weth;
    MockLOCK internal lock;
    MockMarketAdapter internal market;
    MockV3OracleFactory internal v3Factory;
    MockV3OraclePool internal usdcPool; // $LOCK / tUSDC reference pool
    MockV3OraclePool internal wethPool; // $LOCK / tWETH reference pool (also used for native input)

    uint256 internal nextReceipt = 1;

    function setUp() public virtual {
        vm.warp(T0 + 1 days);
        usdc = new MockERC20("Mock USDC (test)", "tUSDC", 6);
        weth = new MockERC20("Mock WETH (test)", "tWETH", 18);
        lock = new MockLOCK();
        market = new MockMarketAdapter(2e18); // 2 LOCK per 1 unit of input (base units)
        _deployEconomics(BurnVerifier.BurnMethod.SupplyReducingBurn);

        vm.startPrank(admin);
        registry.listAsset(address(usdc), AssetRegistry.TokenClass.StandardERC20, 7);
        registry.listAsset(address(weth), AssetRegistry.TokenClass.StandardERC20, 7);
        registry.listAsset(NATIVE, AssetRegistry.TokenClass.Native, 7);
        collector.registerProduct(SWAP, swapAdapter, keccak256("swap fee methodology v1"));
        collector.registerProduct(BRIDGE, bridgeAdapter, keccak256("bridge fee methodology v1"));
        vm.stopPrank();
        _configureBuyback();
    }

    /// Initial buyback configuration goes through the same delayed path as production: schedule, wait
    /// BUYBACK_CONFIG_DELAY, execute. The clock is then put back so that the rest of the fixture timeline (epochs,
    /// settlement) is unchanged; the reference pools' history is back-dated 30 days, so it still covers
    /// the TWAP window.
    function _configureBuyback() internal {
        uint256 t = block.timestamp;
        vm.startPrank(admin);
        executor.scheduleMarket(address(market), address(usdc), address(usdcPool), BUYBACK_TWAP_WINDOW);
        executor.scheduleMarket(address(market), address(weth), address(wethPool), BUYBACK_TWAP_WINDOW);
        executor.scheduleMarket(address(market), NATIVE, address(wethPool), BUYBACK_TWAP_WINDOW);
        executor.scheduleBatchCapIncrease(address(usdc), type(uint128).max);
        executor.scheduleBatchCapIncrease(address(weth), type(uint128).max);
        executor.scheduleBatchCapIncrease(NATIVE, type(uint128).max);
        executor.scheduleKeeperGrant(keeper);
        vm.warp(t + BUYBACK_CONFIG_DELAY);
        executor.executeMarket(address(market), address(usdc), address(usdcPool), BUYBACK_TWAP_WINDOW);
        executor.executeMarket(address(market), address(weth), address(wethPool), BUYBACK_TWAP_WINDOW);
        executor.executeMarket(address(market), NATIVE, address(wethPool), BUYBACK_TWAP_WINDOW);
        executor.executeBatchCapIncrease(address(usdc), type(uint128).max);
        executor.executeBatchCapIncrease(address(weth), type(uint128).max);
        executor.executeBatchCapIncrease(NATIVE, type(uint128).max);
        executor.executeKeeperGrant(keeper);
        vm.stopPrank();
        vm.warp(t);
    }

    /// Tick at which 1 unit of `base` is worth ~`1.0001^BUYBACK_MARKET_TICK` $LOCK, whatever the token order.
    function _marketTick(address base) internal view returns (int24) {
        return base < address(lock) ? BUYBACK_MARKET_TICK : -BUYBACK_MARKET_TICK;
    }

    function _newRefPool(address base, int24 tick) internal returns (MockV3OraclePool p) {
        p = new MockV3OraclePool(base, address(lock), BUYBACK_POOL_FEE, tick, uint32(block.timestamp - 30 days), 1000);
        v3Factory.setPool(base, address(lock), BUYBACK_POOL_FEE, address(p));
    }

    /// Schedule + wait + execute a batch-cap increase, then restore the clock (test helper).
    function _raiseBatchCap(address asset, uint256 cap) internal {
        uint256 t = block.timestamp;
        vm.startPrank(admin);
        executor.scheduleBatchCapIncrease(asset, cap);
        vm.warp(t + BUYBACK_CONFIG_DELAY);
        executor.executeBatchCapIncrease(asset, cap);
        vm.stopPrank();
        vm.warp(t);
    }

    /// Schedule + wait + execute a market approval, then restore the clock (test helper).
    function _approveMarket(address adapter, address asset, address pool) internal {
        uint256 t = block.timestamp;
        vm.startPrank(admin);
        executor.scheduleMarket(adapter, asset, pool, BUYBACK_TWAP_WINDOW);
        vm.warp(t + BUYBACK_CONFIG_DELAY);
        executor.executeMarket(adapter, asset, pool, BUYBACK_TWAP_WINDOW);
        vm.stopPrank();
        vm.warp(t);
    }

    function _deployEconomics(BurnVerifier.BurnMethod method) internal {
        registry = new AssetRegistry(admin);
        collector = new FeeCollector(admin, registry);
        reserve = new BuybackReserve(admin);
        distributor = new RewardDistributor(admin, CHALLENGE_WINDOW, EPOCH_ORIGIN, EPOCH_LENGTH, 0);
        team = new TeamTreasuryLedger(admin, TEAM_TIMELOCK);
        router = new RevenueRouter(
            collector,
            IAllocationSink(address(reserve)),
            IAllocationSink(address(distributor)),
            IAllocationSink(address(team)),
            SETTLEMENT_DELAY
        );
        burnVerifier = new BurnVerifier(admin, address(lock), method);
        v3Factory = new MockV3OracleFactory();
        usdcPool = _newRefPool(address(usdc), _marketTick(address(usdc)));
        wethPool = _newRefPool(address(weth), _marketTick(address(weth)));
        executor = new BuybackExecutor(
            admin, registry, reserve, burnVerifier, address(lock), MAX_SLIPPAGE, address(v3Factory), address(weth), BUYBACK_CONFIG_DELAY, noInitialConfig()
        );

        vm.startPrank(admin);
        collector.bindRouter(address(router));
        reserve.bindRouter(address(router));
        distributor.bindRouter(address(router));
        team.bindRouter(address(router));
        reserve.bindExecutor(address(executor));
        burnVerifier.bindExecutor(address(executor));

        registry.grantRole(registry.ASSET_MANAGER_ROLE(), admin);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), admin);
        collector.grantRole(collector.PAUSER_ROLE(), pauser);
        executor.grantRole(executor.MARKET_MANAGER_ROLE(), admin);
        executor.grantRole(executor.BUYBACK_GUARDIAN_ROLE(), buybackGuardian);
        distributor.grantRole(distributor.ROOT_PUBLISHER_ROLE(), publisher);
        distributor.grantRole(distributor.ROOT_GUARDIAN_ROLE(), guardian);
        distributor.grantRole(distributor.POLICY_ADMIN_ROLE(), policyAdmin);
        team.grantRole(team.TEAM_OPERATOR_ROLE(), teamOperator);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- helpers

    function _rid() internal returns (bytes32) {
        return bytes32(nextReceipt++);
    }

    function _collect(address adapter, bytes32 product, address asset, uint256 amount) internal returns (bytes32 key) {
        return _collectWithId(adapter, product, _rid(), asset, amount);
    }

    function _collectWithId(address adapter, bytes32 product, bytes32 rid, address asset, uint256 amount)
        internal
        returns (bytes32 key)
    {
        if (asset == NATIVE) {
            vm.deal(adapter, adapter.balance + amount);
            vm.prank(adapter);
            (key,) = collector.collect{value: amount}(product, rid, asset, amount);
        } else {
            MockERC20(asset).mint(adapter, amount);
            vm.startPrank(adapter);
            MockERC20(asset).approve(address(collector), amount);
            (key,) = collector.collect(product, rid, asset, amount);
            vm.stopPrank();
        }
    }

    function _one(bytes32 k) internal pure returns (bytes32[] memory a) {
        a = new bytes32[](1);
        a[0] = k;
    }

    /// Collect one swap fee and settle it immediately (after the refund window).
    function _collectAndSettle(address asset, uint256 amount) internal returns (bytes32 key) {
        key = _collect(swapAdapter, SWAP, asset, amount);
        vm.warp(block.timestamp + SETTLEMENT_DELAY);
        router.settle(asset, _one(key));
    }

    function _quote(address asset, uint256 amountIn) internal view returns (BuybackExecutor.Quote memory q) {
        uint256 out = market.quoteExactIn(asset, address(lock), amountIn);
        q = BuybackExecutor.Quote({
            adapter: address(market),
            assetIn: asset,
            amountIn: amountIn,
            quotedOut: out,
            minOut: out,
            issuedAt: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 5 minutes)
        });
    }

    // Merkle convenience: builds leaves for (accounts[i], asset, amounts[i]) in `epoch`.
    function _leaves(uint256 epoch, address[] memory accounts, address asset, uint256[] memory amounts)
        internal
        view
        returns (bytes32[] memory leaves)
    {
        leaves = new bytes32[](accounts.length);
        for (uint256 i = 0; i < accounts.length; ++i) {
            leaves[i] = distributor.leafHash(epoch, accounts[i], asset, amounts[i]);
        }
    }

    function _publishAndActivate(uint256 epoch, bytes32 root, uint256 weight) internal {
        if (block.timestamp < distributor.epochEnd(epoch)) vm.warp(distributor.epochEnd(epoch));
        vm.prank(publisher);
        distributor.proposeRoot(epoch, root, weight, keccak256("snapshot"));
        vm.warp(block.timestamp + CHALLENGE_WINDOW);
    }

    function _root(bytes32[] memory leaves) internal pure returns (bytes32) {
        return MerkleHelper.root(leaves);
    }

    function _proof(bytes32[] memory leaves, uint256 i) internal pure returns (bytes32[] memory) {
        return MerkleHelper.proof(leaves, i);
    }

    function _pair(address a, address b) internal pure returns (address[] memory r) {
        r = new address[](2);
        r[0] = a;
        r[1] = b;
    }

    function _amts(uint256 a, uint256 b) internal pure returns (uint256[] memory r) {
        r = new uint256[](2);
        r[0] = a;
        r[1] = b;
    }
}
