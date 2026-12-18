// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {Economics} from "../src/economics/lib/Economics.sol";
import {AssetRegistry} from "../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../src/economics/BurnVerifier.sol";
import {RewardDistributor} from "../src/economics/RewardDistributor.sol";
import {TeamTreasuryLedger} from "../src/economics/TeamTreasuryLedger.sol";
import {HoodLockEligibilityAdapter} from "../src/economics/HoodLockEligibilityAdapter.sol";
import {IAllocationSink} from "../src/economics/interfaces/IAllocationSink.sol";
import {IRobinhoodLockerView} from "../src/economics/interfaces/IRobinhoodLockerView.sol";
import {RobinhoodLocker} from "../src/mocks/RobinhoodLocker.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockLOCK} from "../src/mocks/MockLOCK.sol";
import {TestOMEGA} from "../src/mocks/TestOMEGA.sol";
import {MockMarketAdapter} from "../src/mocks/MockMarketAdapter.sol";
import {MockV3OraclePool} from "../src/mocks/MockV3OraclePool.sol";
import {noInitialConfig} from "../src/economics/lib/BuybackInit.sol";

/// @title DeployEconomicsLocal — LOCAL ANVIL ONLY.
/// @notice Deploys the economics stack wired to TEST-ONLY mocks (MockLOCK, TestOMEGA, mock DEX and a
///         local copy of RobinhoodLocker). Refuses to run on any chain other than anvil (31337), and
///         explicitly refuses Robinhood Chain mainnet (4663) and testnet (46630).
///
///         Simulate (no broadcast):  forge script script/DeployEconomicsLocal.s.sol
///         Anvil (local only):       anvil &  forge script script/DeployEconomicsLocal.s.sol \
///                                     --rpc-url http://127.0.0.1:8545 --broadcast --private-key <anvil key>
///
///         Reward-policy parameters below are the proposed defaults of docs/reward-policy.md: UTC weekly epochs starting Monday 00:00 UTC,
///         unclaimed rewards retained with no expiry.
///
///         Buyback configuration is DELAYED (red-team RT-06/RT-07): this script only SCHEDULES the market
///         (MockMarketAdapter, tUSDC, reference pool MockV3OraclePool $LOCK/tUSDC, 30 min TWAP), a tUSDC batch cap and the
///         keeper grant. They can be executed after BUYBACK_CONFIG_DELAY (2 days; on anvil: evm_increaseTime) by the
///         market manager / admin. Locally there is no canonical v3 factory (V3_FACTORY = 0) and no wrapped native
///         token (native buybacks disabled); a real deployment must pass the chain's Uniswap v3 factory and WETH.
contract DeployEconomicsLocal is Script {
    uint256 internal constant ANVIL_CHAIN_ID = 31337;
    uint256 internal constant RH_MAINNET = 4663;
    uint256 internal constant RH_TESTNET = 46630;

    // Proposed defaults (docs/reward-policy.md)
    uint256 internal constant EPOCH_ORIGIN = 345_600; // 1970-01-05T00:00:00Z, a Monday
    uint256 internal constant EPOCH_LENGTH = 7 days;
    uint64 internal constant UNCLAIMED_EXPIRY = 0; // retained, no expiry
    uint256 internal constant CHALLENGE_WINDOW = 2 days;
    uint256 internal constant SETTLEMENT_DELAY = 1 hours;
    uint256 internal constant TEAM_TIMELOCK = 7 days;
    uint256 internal constant MAX_SLIPPAGE_BPS = 100;
    uint256 internal constant BUYBACK_CONFIG_DELAY = 2 days;
    uint32 internal constant BUYBACK_TWAP_WINDOW = 30 minutes;
    uint256 internal constant BUYBACK_BATCH_CAP_USDC = 1_000e6;
    // Anvil default dev accounts #7 and #8 (public test keys, LOCAL ONLY): buyback guardian and keeper.
    address internal constant BUYBACK_GUARDIAN = 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955;
    address internal constant BUYBACK_KEEPER = 0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f;

    error RefusedChain(uint256 chainId);

    AssetRegistry public registry;
    FeeCollector public collector;
    RevenueRouter public router;
    BuybackReserve public reserve;
    BuybackExecutor public executor;
    BurnVerifier public burnVerifier;
    RewardDistributor public distributor;
    TeamTreasuryLedger public team;
    HoodLockEligibilityAdapter public eligibility;
    MockERC20 public usdc;
    MockLOCK public lock;
    TestOMEGA public omega;
    MockMarketAdapter public market;
    RobinhoodLocker public locker;
    MockV3OraclePool public refPool;

    function run() external {
        if (block.chainid == RH_MAINNET || block.chainid == RH_TESTNET) revert RefusedChain(block.chainid);
        if (block.chainid != ANVIL_CHAIN_ID) revert RefusedChain(block.chainid);

        vm.startBroadcast();
        address admin = msg.sender;
        _deployMocks(admin);
        _deployCore(admin);
        _wire();
        vm.stopBroadcast();
        _log();
    }

    function _deployMocks(address admin) internal {
        usdc = new MockERC20("Mock USDC (test)", "tUSDC", 6);
        lock = new MockLOCK();
        omega = new TestOMEGA();
        market = new MockMarketAdapter(1e18);
        locker = new RobinhoodLocker(0.005 ether, admin);
    }

    function _deployCore(address admin) internal {
        registry = new AssetRegistry(admin);
        collector = new FeeCollector(admin, registry);
        reserve = new BuybackReserve(admin);
        distributor = new RewardDistributor(admin, CHALLENGE_WINDOW, EPOCH_ORIGIN, EPOCH_LENGTH, UNCLAIMED_EXPIRY);
        team = new TeamTreasuryLedger(admin, TEAM_TIMELOCK);
        router = new RevenueRouter(
            collector,
            IAllocationSink(address(reserve)),
            IAllocationSink(address(distributor)),
            IAllocationSink(address(team)),
            SETTLEMENT_DELAY
        );
        burnVerifier = new BurnVerifier(admin, address(lock), BurnVerifier.BurnMethod.SupplyReducingBurn);
        executor = new BuybackExecutor(
            admin,
            registry,
            reserve,
            burnVerifier,
            address(lock),
            MAX_SLIPPAGE_BPS,
            address(0), // no canonical v3 factory on anvil
            address(0), // no wrapped native on anvil: native buybacks disabled
            BUYBACK_CONFIG_DELAY,
            noInitialConfig()
        );
        eligibility = new HoodLockEligibilityAdapter(IRobinhoodLockerView(address(locker)), address(omega));
    }

    function _wire() internal {
        address admin = msg.sender;
        // Deployed here (after the core contracts) so that earlier CREATE addresses are unchanged.
        // Tick 0: 1 tUSDC base unit = 1 $LOCK base unit, matching MockMarketAdapter(1e18). History back-dated 1 day.
        uint32 firstObs = block.timestamp > 1 days ? uint32(block.timestamp - 1 days) : 0; // in-memory simulation starts at t=1
        refPool = new MockV3OraclePool(address(usdc), address(lock), 3000, 0, firstObs, 100);
        collector.bindRouter(address(router));
        reserve.bindRouter(address(router));
        distributor.bindRouter(address(router));
        team.bindRouter(address(router));
        reserve.bindExecutor(address(executor));
        burnVerifier.bindExecutor(address(executor));
        registry.grantRole(registry.ASSET_MANAGER_ROLE(), admin);
        registry.listAsset(address(usdc), AssetRegistry.TokenClass.StandardERC20, registry.ALL_FLAGS());
        registry.listAsset(Economics.NATIVE, AssetRegistry.TokenClass.Native, registry.ALL_FLAGS());
        executor.grantRole(executor.MARKET_MANAGER_ROLE(), admin);
        executor.grantRole(executor.BUYBACK_GUARDIAN_ROLE(), BUYBACK_GUARDIAN);
        executor.scheduleMarket(address(market), address(usdc), address(refPool), BUYBACK_TWAP_WINDOW);
        executor.scheduleBatchCapIncrease(address(usdc), BUYBACK_BATCH_CAP_USDC);
        executor.scheduleKeeperGrant(BUYBACK_KEEPER);
    }

    function _log() internal view {
        console2.log("chain", block.chainid);
        console2.log("AssetRegistry", address(registry));
        console2.log("FeeCollector", address(collector));
        console2.log("RevenueRouter", address(router));
        console2.log("BuybackReserve", address(reserve));
        console2.log("BuybackExecutor", address(executor));
        console2.log("BurnVerifier", address(burnVerifier));
        console2.log("RewardDistributor", address(distributor));
        console2.log("TeamTreasuryLedger", address(team));
        console2.log("HoodLockEligibilityAdapter", address(eligibility));
        console2.log("MockV3OraclePool", address(refPool));
    }
}
