// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../src/economics/BurnVerifier.sol";
import {RewardDistributor} from "../../src/economics/RewardDistributor.sol";
import {HoodLockEligibilityAdapter} from "../../src/economics/HoodLockEligibilityAdapter.sol";
import {IRobinhoodLockerView} from "../../src/economics/interfaces/IRobinhoodLockerView.sol";
import {OmegaV3BuybackAdapter} from "../../src/economics/OmegaV3BuybackAdapter.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {DeployOmegaBuyback} from "../../script/deploy/DeployOmegaBuyback.s.sol";
import {DeployOmegaRewards} from "../../script/deploy/DeployOmegaRewards.s.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20G {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function totalSupply() external view returns (uint256);
    function deposit() external payable;
}

interface ISwapRouter02G {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IQuoterV2G {
    function quoteExactInput(bytes memory path, uint256 amountIn)
        external
        returns (uint256 amountOut, uint160[] memory, uint32[] memory, uint256);
}

interface ILockerG {
    function lock(address token, uint256 amount, uint256 unlockTime) external payable returns (uint256 id);
    function fee() external view returns (uint256);
}

/// The add-on scripts' run() bodies without the `msg.sender == deployer` check (a test cannot prank and broadcast at
/// once); the broadcast itself still comes from the config deployer (the founder), exactly as in the plan.
contract BuybackScriptHarness is DeployOmegaBuyback {
    function runInTest() external returns (address bv, address adapter, address x) {
        _loadConfig();
        (ECore memory c, MarketCfg[] memory m) = _loadBuyback();
        _validateBuyback(c, m);
        (bv, adapter, x) = _deployBuyback(c, m);
        _checkBuyback(c, m, bv, adapter, x);
        require(checkFailures == 0, "checks failed");
        _writeBuyback(bv, adapter, x, vm.parseJsonString(cfg, ".output"));
    }
}

contract RewardsScriptHarness is DeployOmegaRewards {
    function runInTest() external returns (address adapter) {
        _loadConfig();
        (address locker, address omega, address distributor) = _loadRewards();
        _validateRewards(locker, omega, distributor);
        vm.startBroadcast(deployer);
        adapter = address(new HoodLockEligibilityAdapter(IRobinhoodLockerView(locker), omega));
        vm.stopBroadcast();
        _checkRewards(locker, omega, adapter);
        require(checkFailures == 0, "checks failed");
    }
}

/// A Pons-like stand-in for $OMEGA (FORK ONLY): 1,000,000,000 supply, 18 decimals, all minted to one holder.
contract SyntheticOmega is MockERC20 {
    constructor(address holder) MockERC20("Synthetic OMEGA (fork only)", "sOMEGA", 18) {
        mint(holder, 1_000_000_000e18);
    }
}

/// FORK REHEARSAL — the economics go-live on a fork of Robinhood Chain 4663, with the LIVE core contracts
/// (contracts/deployments/4663/omega.json) and the real $LOCK / WETH pool:
///   1. DeployOmegaBuyback (the add-on plan's script, run as the founder: BurnVerifier, adapter, executor, both bindings)
///   2. product fees (ETH, WETH, USDG) through the live payments OmegaFeeSink -> FeeCollector -> RevenueRouter 40/50/10
///   3. buybacks of $LOCK on the real pools (ETH, WETH direct; USDG -> WETH -> $LOCK), TWAP-floored, then burns
///   4. a spot manipulation in the same block is refused, funds stay reserved
///   5. DeployOmegaRewards with a synthetic Pons-like $OMEGA locked on the real HoodLock locker, then a reward root
///      and a claim from the live RewardDistributor
/// The founder and every other actor are impersonated on the local fork: no key, nothing leaves the local EVM.
///
/// Opt-in:  OMEGA_FORK=1 [OMEGA_FORK_RPC=http://127.0.0.1:8746] forge test --match-contract EconomicsGoLiveFork -vv
contract EconomicsGoLiveForkTest is Test {
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    OmegaFeeSink internal constant PAYMENTS_SINK = OmegaFeeSink(payable(0xb5f35AA91708c4F545b3510ADAeb8b334f443A69));
    RevenueRouter internal constant REVENUE = RevenueRouter(payable(0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2));
    BuybackReserve internal constant RESERVE = BuybackReserve(payable(0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB));
    RewardDistributor internal constant DISTRIBUTOR = RewardDistributor(payable(0x34205fC63e418e7a1C1E0561a3b048678e07bCBB));
    address internal constant TEAM = 0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2;
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    address internal constant LOCKER = 0xD0f7d8c6e9f6D80c297bEbe4F7fD1B9C8125C32F;
    address internal constant LOCK = 0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94;
    address internal constant LOCK_POOL = 0x4562cA679DcCc38f2dd59d28B2eBFEC99f507AF2;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;

    bool internal forked;
    BurnVerifier internal bv;
    OmegaV3BuybackAdapter internal adapter;
    BuybackExecutor internal x;
    string internal tmpDir;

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
        if (RESERVE.executor() != address(0)) {
            // Already live: rehearse against the real contracts.
            x = BuybackExecutor(payable(RESERVE.executor()));
            bv = x.burnVerifier();
            adapter = OmegaV3BuybackAdapter(payable(vm.envAddress("OMEGA_FORK_BUYBACK_ADAPTER")));
            return;
        }
        tmpDir = string.concat("deployments/.fork-econ-", vm.toString(block.number));
        vm.createDir(tmpDir, true);
        string memory cfgPath = string.concat(tmpDir, "/economics.config.json");
        string memory out = string.concat(tmpDir, "/economics.json");
        string memory cfg = vm.readFile("deploy/economics.config.json");
        vm.writeFile(cfgPath, cfg);
        vm.writeJson(string.concat("\"", out, "\""), cfgPath, ".output");
        vm.setEnv("OMEGA_DEPLOY_CONFIG", cfgPath);
        vm.setEnv("OMEGA_CORE_DEPLOYMENT", "deployments/4663/omega.json");
        vm.deal(FOUNDER, 1 ether);
        BuybackScriptHarness s = new BuybackScriptHarness();
        (address b, address a, address e) = s.runInTest();
        bv = BurnVerifier(b);
        adapter = OmegaV3BuybackAdapter(payable(a));
        x = BuybackExecutor(payable(e));
        vm.removeDir(tmpDir, true);
    }

    // ---------------------------------------------------------------- helpers

    function _bal(address t, address who) internal view returns (uint256) {
        return t == NATIVE ? who.balance : IERC20G(t).balanceOf(who);
    }

    function _fee(address asset, uint256 amount) internal returns (bytes32 key) {
        if (asset == NATIVE) {
            vm.deal(address(this), amount);
            (bool ok,) = address(PAYMENTS_SINK).call{value: amount}("");
            require(ok);
        } else {
            require(IERC20G(asset).transfer(address(PAYMENTS_SINK), amount));
        }
        key = PAYMENTS_SINK.flush(asset);
    }

    function _buyUsdg(uint256 eth) internal returns (uint256 out) {
        vm.deal(address(this), eth);
        out = ISwapRouter02G(SWAP_ROUTER02).exactInputSingle{value: eth}(
            ISwapRouter02G.ExactInputSingleParams(WETH, USDG, 100, address(this), eth, 0, 0)
        );
    }

    /// Settle one receipt of `asset` and check the exact 40/50/10 increments.
    function _settle(address asset, bytes32 key, uint256 amount) internal {
        uint256[3] memory b0 = [_bal(asset, address(RESERVE)), _bal(asset, address(DISTRIBUTOR)), _bal(asset, TEAM)];
        RevenueRouter.Ledger memory l0 = REVENUE.ledger(asset);
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = key;
        REVENUE.settle(asset, keys);
        (uint256 eb, uint256 er, uint256 et,) = REVENUE.splitOf(REVENUE.ledger(asset).cumulativeSettled);
        assertEq(_bal(asset, address(RESERVE)) - b0[0], eb - l0.toBuyback, "40% to the buyback reserve");
        assertEq(_bal(asset, address(DISTRIBUTOR)) - b0[1], er - l0.toRewards, "50% to the reward distributor");
        assertEq(_bal(asset, TEAM) - b0[2], et - l0.toTeam, "10% to the team ledger");
        assertApproxEqAbs(_bal(asset, address(RESERVE)) - b0[0], amount * 4000 / 10_000, 2);
        assertApproxEqAbs(_bal(asset, address(DISTRIBUTOR)) - b0[1], amount * 5000 / 10_000, 2);
        assertApproxEqAbs(_bal(asset, TEAM) - b0[2], amount * 1000 / 10_000, 2);
    }

    function _path(address asset) internal view returns (bytes memory) {
        (address lp, address hp) = adapter.routePools(asset);
        lp;
        if (hp == address(0)) return abi.encodePacked(asset == NATIVE ? WETH : asset, uint24(10_000), LOCK);
        return abi.encodePacked(asset, uint24(100), WETH, uint24(10_000), LOCK);
    }

    /// The keeper's quote as the settlement planner builds it: live QuoterV2 output, minOut = max(1% below it, TWAP floor).
    function _quote(address asset, uint256 amountIn) internal returns (BuybackExecutor.Quote memory q) {
        (uint256 quoted,,,) = IQuoterV2G(QUOTER_V2).quoteExactInput(_path(asset), amountIn);
        (, uint256 floor) = x.twapFloor(address(adapter), asset, amountIn);
        uint256 minOut = quoted * 9_900 / 10_000;
        if (minOut < floor) minOut = floor;
        q = BuybackExecutor.Quote({
            adapter: address(adapter),
            assetIn: asset,
            amountIn: amountIn,
            quotedOut: quoted,
            minOut: minOut,
            issuedAt: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 5 minutes)
        });
    }

    function _buyback(address asset) internal returns (uint256 purchaseId, uint256 spent, uint256 lockOut) {
        uint256 reserved = RESERVE.reserved(asset);
        uint256 cap = x.maxBatchIn(asset);
        spent = reserved < cap ? reserved : cap;
        BuybackExecutor.Quote memory q = _quote(asset, spent);
        uint256 bv0 = _bal(LOCK, address(bv));
        vm.prank(FOUNDER); // roles.keeper
        (bool ok, uint256 id) = x.executeBuyback(q);
        assertTrue(ok, "buyback filled on the real pool");
        purchaseId = id;
        lockOut = _bal(LOCK, address(bv)) - bv0;
        assertGe(lockOut, q.minOut, "at least minOut");
        assertEq(bv.queuedByPurchase(id), lockOut, "queued for burning");
        assertEq(RESERVE.reserved(asset), reserved - spent, "reserve debited by exactly amountIn");
        assertEq(_bal(asset, address(x)), 0, "executor keeps no input");
        assertEq(_bal(WETH, address(adapter)) + _bal(USDG, address(adapter)) + _bal(LOCK, address(adapter)), 0, "adapter keeps nothing");
        console2.log("buyback asset", asset);
        console2.log("  spent", spent);
        console2.log("  LOCK out", lockOut);
    }

    // ---------------------------------------------------------------- tests

    function test_addon_deployedLikeThePlan() public onlyFork {
        assertEq(RESERVE.executor(), address(x), "reserve bound to the executor");
        assertEq(bv.executor(), address(x));
        assertEq(uint8(bv.METHOD()), uint8(BurnVerifier.BurnMethod.IrrecoverableTransfer), "LOCK has no burn(): dead address");
        assertTrue(x.hasRole(x.KEEPER_ROLE(), FOUNDER) && x.hasRole(x.BUYBACK_GUARDIAN_ROLE(), FOUNDER));
        (address pool,,) = x.markets(address(adapter), WETH);
        assertEq(pool, LOCK_POOL, "the token's own liquidity pool is the market");
    }

    /// The whole money path: fees -> 40/50/10 -> buyback on the real pool -> burn to 0x...dEaD.
    function test_goLive_feesSplitBuybackBurn() public onlyFork {
        // Fees in all three fee assets.
        vm.deal(address(this), 2 ether);
        IERC20G(WETH).deposit{value: 1 ether}();
        uint256 usdg = _buyUsdg(0.5 ether);
        bytes32 kEth = _fee(NATIVE, 1 ether);
        bytes32 kWeth = _fee(WETH, 1 ether);
        bytes32 kUsdg = _fee(USDG, usdg);
        // Settlement is permissionless after the refund window; the TWAP window passes too (no swaps meanwhile:
        // the 30-minute average equals the current price, as it would on a quiet pool).
        vm.warp(block.timestamp + REVENUE.SETTLEMENT_DELAY() + 31 minutes);
        vm.roll(block.number + 10);
        _settle(NATIVE, kEth, 1 ether);
        _settle(WETH, kWeth, 1 ether);
        _settle(USDG, kUsdg, usdg);
        uint256[3] memory reserved = [RESERVE.reserved(NATIVE), RESERVE.reserved(WETH), RESERVE.reserved(USDG)];
        assertApproxEqAbs(reserved[0], 0.4 ether, 2);

        uint256 supply0 = IERC20G(LOCK).totalSupply();
        uint256 dead0 = _bal(LOCK, DEAD);
        address[3] memory assets = [NATIVE, WETH, USDG];
        uint256 totalOut;
        for (uint256 i = 0; i < 3; ++i) {
            (uint256 id, uint256 spent, uint256 out) = _buyback(assets[i]);
            assertEq(x.totalSpent(assets[i]) + RESERVE.reserved(assets[i]), reserved[i], "40% = spent + still reserved");
            totalOut += out;
            vm.prank(makeAddr("anyone")); // burning is permissionless
            bv.burn(id);
            assertEq(bv.queuedByPurchase(id), 0);
            spent;
            // Every market buys on the same $LOCK pool: the next buyback waits for the 30-minute average to catch up
            // with this purchase (back to back, the floor would refuse it and the funds would stay reserved).
            vm.warp(block.timestamp + 31 minutes);
            vm.roll(block.number + 10);
        }
        assertEq(_bal(LOCK, DEAD) - dead0, totalOut, "every purchased LOCK is at 0x...dEaD");
        assertEq(bv.totalIrrecoverable(), totalOut);
        assertEq(_bal(LOCK, address(bv)), 0, "burn verifier holds nothing");
        assertEq(IERC20G(LOCK).totalSupply(), supply0, "irrecoverable transfer, not a supply reduction");
        assertEq(x.totalLockPurchased(), totalOut);
        assertEq(bv.burnCount(), 3);
    }

    /// A same-block push of the $LOCK price (an attacker buys $LOCK first) cannot make the buyback overpay: the floor
    /// comes from the 30-minute average, so the keeper's minOut at the manipulated price reverts, and a floor-level
    /// minOut makes the swap fail and the funds stay reserved.
    function test_spotManipulation_refused() public onlyFork {
        vm.deal(address(this), 1 ether);
        bytes32 k = _fee(NATIVE, 1 ether);
        vm.warp(block.timestamp + REVENUE.SETTLEMENT_DELAY() + 31 minutes);
        vm.roll(block.number + 10);
        _settle(NATIVE, k, 1 ether);
        uint256 amountIn = x.maxBatchIn(NATIVE);
        (uint256 honest,,,) = IQuoterV2G(QUOTER_V2).quoteExactInput(_path(NATIVE), amountIn);

        address attacker = makeAddr("attacker");
        vm.deal(attacker, 3 ether);
        vm.prank(attacker);
        ISwapRouter02G(SWAP_ROUTER02).exactInputSingle{value: 3 ether}(
            ISwapRouter02G.ExactInputSingleParams(WETH, LOCK, 10_000, attacker, 3 ether, 0, 0)
        );
        (uint256 manipulated,,,) = IQuoterV2G(QUOTER_V2).quoteExactInput(_path(NATIVE), amountIn);
        assertLt(manipulated, honest * 80 / 100, "the push makes LOCK much dearer");
        (, uint256 floor) = x.twapFloor(address(adapter), NATIVE, amountIn);
        assertGt(floor, manipulated, "the TWAP floor ignores the same-block push");

        uint256 reserved = RESERVE.reserved(NATIVE);
        BuybackExecutor.Quote memory q = BuybackExecutor.Quote(address(adapter), NATIVE, amountIn, manipulated, manipulated, uint64(block.timestamp), uint64(block.timestamp + 5 minutes));
        vm.prank(FOUNDER);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BelowTwapFloor.selector, manipulated, floor));
        x.executeBuyback(q);
        q.quotedOut = floor;
        q.minOut = floor;
        vm.prank(FOUNDER);
        (bool ok,) = x.executeBuyback(q);
        assertFalse(ok, "market failure recorded, nothing bought");
        assertEq(RESERVE.reserved(NATIVE), reserved, "funds stay reserved");
        assertEq(x.purchaseCount(), 0);
    }

    /// $LOCK's launch limits (max wallet 5%, max tx) are over: the dead address can receive more than 5% of supply.
    function test_lockLimitsOver_deadAddressReceivesLargeAmounts() public onlyFork {
        uint256 big = IERC20G(LOCK).totalSupply() * 6 / 100;
        uint256 d0 = _bal(LOCK, DEAD);
        vm.prank(LOCK_POOL);
        IERC20G(LOCK).transfer(DEAD, big);
        assertEq(_bal(LOCK, DEAD) - d0, big);
    }

    /// Weekly rewards with a synthetic Pons-like $OMEGA: lock it on the REAL HoodLock locker, deploy the eligibility
    /// adapter with the add-on script, fund an epoch through the live 40/50/10 split, publish a root, claim.
    function test_rewards_syntheticOmega_lockEligibilityRootClaim() public onlyFork {
        address holder = makeAddr("omega-holder");
        SyntheticOmega omega = new SyntheticOmega(holder);
        uint256 lockFee = ILockerG(LOCKER).fee();
        vm.deal(holder, 1 ether);
        vm.startPrank(holder);
        omega.approve(LOCKER, type(uint256).max);
        uint256 lockId = ILockerG(LOCKER).lock{value: lockFee}(address(omega), 10_000_000e18, block.timestamp + 90 days);
        vm.stopPrank();

        HoodLockEligibilityAdapter elig = _deployRewards(address(omega));
        (address owner, uint256 amt) = elig.eligibleAmount(lockId);
        assertEq(owner, holder);
        assertEq(amt, 10_000_000e18, "locked synthetic OMEGA is eligible");
        _fundEpochAndClaim(holder);
    }

    function _deployRewards(address omega) internal returns (HoodLockEligibilityAdapter) {
        string memory dir = string.concat("deployments/.fork-rewards-", vm.toString(block.number));
        vm.createDir(dir, true);
        string memory cfgPath = string.concat(dir, "/rewards.config.json");
        vm.writeFile(cfgPath, vm.readFile("deploy/rewards.config.json"));
        vm.writeJson(string.concat("\"", dir, "/rewards.json\""), cfgPath, ".output");
        vm.writeJson(string.concat("\"", vm.toString(omega), "\""), cfgPath, ".tokens.omega");
        vm.setEnv("OMEGA_DEPLOY_CONFIG", cfgPath);
        vm.setEnv("OMEGA_CORE_DEPLOYMENT", "deployments/4663/omega.json");
        RewardsScriptHarness s = new RewardsScriptHarness();
        vm.deal(FOUNDER, 1 ether);
        address a = s.runInTest();
        vm.removeDir(dir, true);
        return HoodLockEligibilityAdapter(a);
    }

    /// Fund the current epoch (a fee settles 50% into the distributor), close it, publish a one-leaf root, claim.
    function _fundEpochAndClaim(address holder) internal {
        vm.deal(address(this), 1 ether);
        bytes32 k = _fee(NATIVE, 1 ether);
        vm.warp(block.timestamp + REVENUE.SETTLEMENT_DELAY() + 1);
        uint256 epoch = DISTRIBUTOR.currentEpoch();
        _settle(NATIVE, k, 1 ether);
        uint256 funded = DISTRIBUTOR.available(epoch, NATIVE);
        assertGe(funded, 0.5 ether - 2);
        vm.warp(DISTRIBUTOR.epochEnd(epoch) + 1 hours);
        bytes32 leaf = DISTRIBUTOR.leafHash(epoch, holder, NATIVE, funded);
        vm.prank(FOUNDER); // ROOT_PUBLISHER_ROLE
        DISTRIBUTOR.proposeRoot(epoch, leaf, 1, keccak256("fork snapshot"));
        bytes32[] memory proof = new bytes32[](0);
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.RootNotActive.selector, epoch));
        DISTRIBUTOR.claim(epoch, holder, NATIVE, funded, proof);
        vm.warp(block.timestamp + DISTRIBUTOR.CHALLENGE_WINDOW());
        uint256 h0 = holder.balance;
        DISTRIBUTOR.claim(epoch, holder, NATIVE, funded, proof);
        assertEq(holder.balance - h0, funded, "locker claimed the epoch's 50% share");
        vm.expectRevert(abi.encodeWithSelector(RewardDistributor.AlreadyClaimed.selector, epoch, holder, NATIVE));
        DISTRIBUTOR.claim(epoch, holder, NATIVE, funded, proof);
    }

    receive() external payable {}
}
