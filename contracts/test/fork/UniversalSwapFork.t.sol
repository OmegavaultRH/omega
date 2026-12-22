// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {BurnVerifier} from "../../src/economics/BurnVerifier.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {MockLOCK} from "../../src/mocks/MockLOCK.sol";
import {OmegaTokenRiskProbe} from "../../src/dex/lens/OmegaTokenRiskProbe.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20U {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
    function deposit() external payable;
}

interface IQuoterV2Path {
    function quoteExactInput(bytes memory path, uint256 amountIn)
        external
        returns (uint256 amountOut, uint160[] memory, uint32[] memory, uint256 gasEstimate);
}

interface IV4Extsload {
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IV4Quoter {
    struct QuoteExactSingleParams {
        IV4PoolManagerSwap.PoolKey poolKey;
        bool zeroForOne;
        uint128 exactAmount;
        bytes hookData;
    }

    function quoteExactInputSingle(QuoteExactSingleParams memory params)
        external
        returns (uint256 amountOut, uint256 gasEstimate);
}

/// FORK TEST — OmegaUniversalSwapAdapter against the DEPLOYED Uniswap SwapRouter02 / QuoterV2 / v4 PoolManager / v4
/// Quoter / WETH on Robinhood Chain 4663, buying and selling real long-tail tokens. Everything runs in the local EVM
/// (or a local anvil fork); nothing is signed for or broadcast to the real network. Synthetic user, no real keys.
///
/// Opt-in:  OMEGA_FORK=1 [OMEGA_FORK_RPC=http://127.0.0.1:8746] forge test --match-contract UniversalSwapFork -vv
/// The economics contracts, the fee config and the adapter are fresh local deployments on the fork.
contract UniversalSwapForkTest is EconomicsFixture {
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address internal constant V4_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant V4_QUOTER = 0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94;
    /// Long-tail tokens found on-chain 2026-12-14 (PoolCreated logs of the v3 factory): unlisted, launchpad-made.
    /// Their names say nothing about identity; the addresses are what is tested.
    address internal constant JEPA = 0xDF6C8Bca83d2BE1D612C3673054cCAff81401963; // WETH/JEPA v3 pool, fee 100
    address internal constant NOVA = 0x1b79513592E26fC31954464E43dF1551d67dd67D; // WETH/NOVA v3 pool, fee 100
    uint24 internal constant LT_FEE = 100;
    /// v4 pool used by the v4 tests: a hookless native-ETH pool, found AT RUNTIME on the forked chain (see
    /// `_findV4Pool`), because long-tail v4 pools drain and die (the earlier constant, HOMIE/ETH fee 100 tick spacing
    /// 1, had zero liquidity by 2026-12-15). Pin one with OMEGA_FORK_v4Token [+ OMEGA_FORK_V4_FEE,
    /// OMEGA_FORK_V4_TICK_SPACING]; widen the search with OMEGA_FORK_V4_SCAN_BLOCKS (default 400k blocks back).
    bytes32 internal constant V4_INITIALIZE_TOPIC =
        keccak256("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)");
    uint256 internal constant V4_POOLS_SLOT = 6; // PoolManager `_pools` mapping (v4-core StateLibrary.POOLS_SLOT)
    uint24 internal constant V4_MAX_SCAN_FEE = 10_000; // static LP fee up to 1%, never a dynamic-fee pool
    uint256 internal constant V4_MAX_PROBES = 20;
    uint256 internal constant V4_PROBE_ETH = 0.005 ether; // the size the v4 tests trade
    address internal v4Token; // address(0) until `_findV4Pool` found one
    uint24 internal v4Fee;
    int24 internal v4TickSpacing;

    bytes32 internal constant UNI = keccak256("omega.product.dex.swap.universal.fork");

    bool internal forked;
    U internal uni;
    OmegaFeeConfig internal feeCfg;
    address internal user = makeAddr("fork-user");
    uint256 internal n;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public virtual override {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663, "not 4663");
        forked = true;
        lock = new MockLOCK();
        _deployEconomics(BurnVerifier.BurnMethod.SupplyReducingBurn);

        bytes32[] memory prods = new bytes32[](2);
        uint16[] memory bps = new uint16[](2);
        (prods[0], bps[0]) = (keccak256("SWAP_STANDARD"), 30);
        (prods[1], bps[1]) = (keccak256("SWAP_STABLE"), 10);
        address[] memory stables = new address[](1);
        stables[0] = USDG;
        feeCfg = new OmegaFeeConfig(admin, address(0), address(0), prods, bps, stables);

        vm.startPrank(admin);
        registry.listAsset(WETH, AssetRegistry.TokenClass.StandardERC20, 7);
        registry.listAsset(USDG, AssetRegistry.TokenClass.StandardERC20, 7);
        uni = new U(admin, collector, IOmegaFeeConfig(address(feeCfg)), UNI, WETH, stables, 2 days);
        uni.grantRole(uni.VENUE_MANAGER_ROLE(), admin);
        collector.registerProduct(UNI, address(uni), keccak256("fork"));
        uni.proposeVenue(SWAP_ROUTER02, 0);
        uni.proposeVenue(V4_POOL_MANAGER, 1);
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        uni.enableVenue(SWAP_ROUTER02);
        uni.enableVenue(V4_POOL_MANAGER);

        vm.deal(user, 20 ether);
        vm.startPrank(user);
        IERC20U(WETH).deposit{value: 10 ether}();
        IERC20U(WETH).approve(address(uni), type(uint256).max);
        IERC20U(USDG).approve(address(uni), type(uint256).max);
        IERC20U(JEPA).approve(address(uni), type(uint256).max);
        IERC20U(NOVA).approve(address(uni), type(uint256).max);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- v4 pool discovery (read from the fork)

    /// Runs the v4 test only if a usable pool exists on the forked chain; skips otherwise (never a false failure).
    modifier withV4Pool() {
        if (!_findV4Pool()) {
            vm.skip(true);
            return;
        }
        _;
    }

    /// Finds a hookless native-ETH v4 pool that a 0.005 ETH round trip works on, newest first, from the
    /// PoolManager's Initialize logs. Each candidate is checked by the token-risk probe (buy, transfer, sell, no
    /// tax) inside a state snapshot that is reverted, so the test itself starts from the untouched fork state.
    function _findV4Pool() internal returns (bool) {
        address pinned = vm.envOr("OMEGA_FORK_v4Token", address(0));
        if (pinned != address(0)) {
            return _useV4Pool(
                pinned,
                uint24(vm.envOr("OMEGA_FORK_V4_FEE", uint256(100))),
                int24(vm.envOr("OMEGA_FORK_V4_TICK_SPACING", int256(1)))
            );
        }
        uint256 head = vm.getBlockNumber();
        uint256 window = vm.envOr("OMEGA_FORK_V4_SCAN_BLOCKS", uint256(400_000));
        uint256 floor = head > window ? head - window : 0;
        bytes32[] memory topics = new bytes32[](1);
        topics[0] = V4_INITIALIZE_TOPIC;
        uint256 probes;
        // Newest chunk first; 100k blocks per request stays far below the RPC's 10k-log limit.
        for (uint256 to = head; to > floor && probes < V4_MAX_PROBES;) {
            uint256 from = to > floor + 100_000 ? to - 100_000 : floor;
            Vm.EthGetLogs[] memory logs = vm.eth_getLogs(from, to, V4_POOL_MANAGER, topics);
            for (uint256 i = logs.length; i > 0 && probes < V4_MAX_PROBES; --i) {
                Vm.EthGetLogs memory l = logs[i - 1];
                if (l.topics.length != 4 || l.topics[2] != bytes32(0)) continue; // currency0 must be native ETH
                (uint24 fee, int24 ts, address hooks) = abi.decode(l.data, (uint24, int24, address));
                if (hooks != address(0) || fee > V4_MAX_SCAN_FEE || ts <= 0) continue;
                if (_v4Liquidity(l.topics[1]) == 0) continue;
                ++probes;
                if (_useV4Pool(address(uint160(uint256(l.topics[3]))), fee, ts)) return true;
            }
            if (from == floor) break;
            to = from - 1;
        }
        return false;
    }

    function _v4Liquidity(bytes32 poolId) internal view returns (uint128) {
        bytes32 stateSlot = keccak256(abi.encode(poolId, V4_POOLS_SLOT));
        return uint128(uint256(IV4Extsload(V4_POOL_MANAGER).extsload(bytes32(uint256(stateSlot) + 3))));
    }

    function _useV4Pool(address token, uint24 fee, int24 ts) internal returns (bool ok) {
        (v4Token, v4Fee, v4TickSpacing) = (token, fee, ts);
        uint256 snap = vm.snapshotState();
        try _probe().probeV4Native(V4_POOL_MANAGER, _v4Key(), V4_PROBE_ETH) returns (OmegaTokenRiskProbe.Result memory r) {
            ok = r.buyOk && r.sellOk && r.transferOk && r.bought > 0 && r.bought == r.reportedBuy
                && r.transferReceived == r.transferSent && r.soldFor > 0;
        } catch {}
        vm.revertToState(snap);
        if (!ok) {
            v4Token = address(0);
            return false;
        }
        emit log_named_address("v4 pool token (found on the fork)", token);
        emit log_named_uint("v4 pool fee", fee);
        vm.prank(user);
        IERC20U(token).approve(address(uni), type(uint256).max);
    }

    // ---------------------------------------------------------------- helpers

    function _v3(address a, address b) internal pure returns (bytes memory) {
        return abi.encodePacked(a, LT_FEE, b);
    }

    function _leg3(bytes memory path, address tin, address tout) internal pure returns (U.Leg memory) {
        return U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: tin, tokenOut: tout, data: path});
    }

    function _v4Key() internal view returns (IV4PoolManagerSwap.PoolKey memory) {
        return IV4PoolManagerSwap.PoolKey({
            currency0: address(0), currency1: v4Token, fee: v4Fee, tickSpacing: v4TickSpacing, hooks: address(0)
        });
    }

    function _leg4(bool zeroForOne, address tin, address tout) internal view returns (U.Leg memory) {
        U.V4Hop[] memory h = new U.V4Hop[](1);
        h[0] = U.V4Hop({key: _v4Key(), zeroForOne: zeroForOne});
        return U.Leg({kind: 1, venue: V4_POOL_MANAGER, tokenIn: tin, tokenOut: tout, data: abi.encode(h)});
    }

    function _one(U.Leg memory a) internal pure returns (U.Leg[] memory l) {
        l = new U.Leg[](1);
        l[0] = a;
    }

    function _two(U.Leg memory a, U.Leg memory b) internal pure returns (U.Leg[] memory l) {
        l = new U.Leg[](2);
        (l[0], l[1]) = (a, b);
    }

    function _q(address tin, address tout, uint256 amountIn, U.Leg[] memory legs, uint256 minOut)
        internal
        returns (U.UniversalSwapQuote memory q)
    {
        address mid = legs.length == 2 ? legs[0].tokenOut : address(0);
        (, address ft) = uni.feeSideFor(tin, mid, tout);
        q = U.UniversalSwapQuote({
            user: user,
            tokenIn: tin,
            tokenOut: tout,
            amountIn: amountIn,
            legs: legs,
            feeToken: ft,
            feeBps: uni.currentFeeBps(tin, tout),
            minAmountOut: minOut,
            recipient: user,
            nonce: ++n,
            deadline: uint64(block.timestamp + 120)
        });
    }

    function _quoteV3(bytes memory path, uint256 amountIn) internal returns (uint256 out) {
        (out,,,) = IQuoterV2Path(QUOTER_V2).quoteExactInput(path, amountIn);
    }

    function _quoteV4(bool zeroForOne, uint256 amountIn) internal returns (uint256 out) {
        (out,) = IV4Quoter(V4_QUOTER).quoteExactInputSingle(
            IV4Quoter.QuoteExactSingleParams({poolKey: _v4Key(), zeroForOne: zeroForOne, exactAmount: uint128(amountIn), hookData: ""})
        );
    }

    function _swap(U.UniversalSwapQuote memory q) internal returns (uint256 out, bytes32 rid) {
        vm.prank(user);
        (out, rid) = uni.swap(q, "");
    }

    function _bal(address t, address who) internal view returns (uint256) {
        return IERC20U(t).balanceOf(who);
    }

    function _assertClean() internal view {
        address[4] memory t = [WETH, USDG, JEPA, NOVA];
        for (uint256 i = 0; i < t.length; ++i) {
            assertEq(_bal(t[i], address(uni)), 0, "adapter holds a token");
            assertEq(IERC20U(t[i]).allowance(address(uni), SWAP_ROUTER02), 0, "router allowance");
            assertEq(IERC20U(t[i]).allowance(address(uni), address(collector)), 0, "collector allowance");
        }
        if (v4Token != address(0)) assertEq(_bal(v4Token, address(uni)), 0, "adapter holds v4 token");
        assertEq(address(uni).balance, 0, "adapter holds ETH");
    }

    function _receipt(bytes32 rid) internal view returns (FeeCollector.Receipt memory) {
        return collector.getReceipt(collector.receiptKey(UNI, rid));
    }

    // ---------------------------------------------------------------- v3 long-tail buy / sell

    function test_fork_buyLongTail_v3_inputFee_matchesQuoter() public onlyFork {
        uint256 amountIn = 0.01 ether;
        uint256 fee = amountIn * 30 / 10_000;
        uint256 quoted = _quoteV3(_v3(WETH, JEPA), amountIn - fee);
        U.UniversalSwapQuote memory q = _q(WETH, JEPA, amountIn, _one(_leg3(_v3(WETH, JEPA), WETH, JEPA)), quoted * 99 / 100);
        uint256 before = _bal(JEPA, user);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, quoted, "delivered == QuoterV2 quote at the same block");
        assertEq(_bal(JEPA, user) - before, out);
        assertEq(_receipt(rid).asset, WETH);
        assertEq(_receipt(rid).amount, fee);
        _assertClean();
    }

    function test_fork_sellLongTail_v3_outputFee() public onlyFork {
        test_fork_buyLongTail_v3_inputFee_matchesQuoter();
        uint256 amountIn = _bal(JEPA, user) / 2;
        uint256 gross = _quoteV3(_v3(JEPA, WETH), amountIn);
        uint256 fee = gross * 30 / 10_000;
        U.UniversalSwapQuote memory q = _q(JEPA, WETH, amountIn, _one(_leg3(_v3(JEPA, WETH), JEPA, WETH)), (gross - fee) * 99 / 100);
        uint256 before = _bal(WETH, user);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, gross - fee);
        assertEq(_bal(WETH, user) - before, gross - fee);
        assertEq(_receipt(rid).asset, WETH);
        assertEq(_receipt(rid).amount, fee);
        _assertClean();
        emit log_named_uint("JEPA sold", amountIn);
        emit log_named_uint("WETH received (net)", out);
    }

    function test_fork_buyWithNativeEth() public onlyFork {
        uint256 amountIn = 0.005 ether;
        U.UniversalSwapQuote memory q = _q(WETH, JEPA, amountIn, _one(_leg3(_v3(WETH, JEPA), WETH, JEPA)), 1);
        uint256 eth = user.balance;
        vm.prank(user);
        uni.swap{value: amountIn}(q, "");
        assertEq(user.balance, eth - amountIn);
        assertGt(_bal(JEPA, user), 0);
        _assertClean();
    }

    function test_fork_multiHop_usdgToLongTail_viaWeth_oneLeg() public onlyFork {
        deal(USDG, user, 1_000e6);
        bytes memory path = abi.encodePacked(USDG, uint24(500), WETH, LT_FEE, JEPA);
        uint256 amountIn = 20e6;
        uint256 quoted = _quoteV3(path, amountIn - amountIn * 30 / 10_000);
        U.UniversalSwapQuote memory q = _q(USDG, JEPA, amountIn, _one(_leg3(path, USDG, JEPA)), quoted * 99 / 100);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, quoted);
        assertEq(_receipt(rid).asset, USDG);
        _assertClean();
    }

    function test_fork_longTailToLongTail_middleFeeInWeth() public onlyFork {
        test_fork_buyLongTail_v3_inputFee_matchesQuoter();
        uint256 amountIn = _bal(JEPA, user) / 2;
        uint256 mid = _quoteV3(_v3(JEPA, WETH), amountIn);
        uint256 fee = mid * 30 / 10_000;
        uint256 quoted = _quoteV3(_v3(WETH, NOVA), mid - fee);
        U.UniversalSwapQuote memory q = _q(
            JEPA, NOVA, amountIn, _two(_leg3(_v3(JEPA, WETH), JEPA, WETH), _leg3(_v3(WETH, NOVA), WETH, NOVA)), quoted * 99 / 100
        );
        assertEq(q.feeToken, WETH);
        uint256 before = _bal(NOVA, user);
        (uint256 out, bytes32 rid) = _swap(q);
        assertEq(out, quoted);
        assertEq(_bal(NOVA, user) - before, quoted);
        assertEq(_receipt(rid).asset, WETH);
        assertEq(_receipt(rid).amount, fee);
        _assertClean();
    }

    function test_fork_minOutAboveMarket_reverts_nothingMoves() public onlyFork {
        uint256 amountIn = 0.01 ether;
        uint256 quoted = _quoteV3(_v3(WETH, JEPA), amountIn - amountIn * 30 / 10_000);
        U.UniversalSwapQuote memory q = _q(WETH, JEPA, amountIn, _one(_leg3(_v3(WETH, JEPA), WETH, JEPA)), quoted + 1);
        uint256 w = _bal(WETH, user);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(U.InsufficientOutput.selector, quoted, quoted + 1));
        uni.swap(q, "");
        assertEq(_bal(WETH, user), w);
    }

    function test_fork_feeSettles_40_50_10() public onlyFork {
        U.UniversalSwapQuote memory q = _q(WETH, JEPA, 1 ether, _one(_leg3(_v3(WETH, JEPA), WETH, JEPA)), 1);
        (, bytes32 rid) = _swap(q);
        uint256 fee = _receipt(rid).amount;
        vm.warp(block.timestamp + SETTLEMENT_DELAY + 1);
        router.settle(WETH, _one32(collector.receiptKey(UNI, rid)));
        assertEq(_bal(WETH, address(reserve)), fee * 4000 / 10_000);
        assertEq(_bal(WETH, address(distributor)), fee * 5000 / 10_000);
        assertEq(_bal(WETH, address(team)), fee * 1000 / 10_000);
    }

    function _one32(bytes32 k) internal pure returns (bytes32[] memory a) {
        a = new bytes32[](1);
        a[0] = k;
    }

    // ---------------------------------------------------------------- v4 (real PoolManager, native ETH pool)

    function test_fork_v4_buyAndSell_nativePool() public onlyFork withV4Pool {
        uint256 amountIn = 0.005 ether;
        uint256 fee = amountIn * 30 / 10_000;
        uint256 quoted = _quoteV4(true, amountIn - fee);
        U.UniversalSwapQuote memory q = _q(WETH, v4Token, amountIn, _one(_leg4(true, WETH, v4Token)), quoted * 99 / 100);
        uint256 before = _bal(v4Token, user);
        (uint256 out,) = _swap(q);
        assertEq(out, quoted, "v4 delivered == v4 Quoter");
        assertEq(_bal(v4Token, user) - before, out);
        _assertClean();

        uint256 sellIn = out / 2;
        uint256 gross = _quoteV4(false, sellIn);
        q = _q(v4Token, WETH, sellIn, _one(_leg4(false, v4Token, WETH)), (gross - gross * 30 / 10_000) * 99 / 100);
        uint256 w = _bal(WETH, user);
        (uint256 out2, bytes32 rid) = _swap(q);
        assertEq(out2, gross - gross * 30 / 10_000);
        assertEq(_bal(WETH, user) - w, out2);
        assertEq(_receipt(rid).asset, WETH);
        _assertClean();
    }

    function test_fork_mixed_v3ThenV4_middleFee() public onlyFork withV4Pool {
        test_fork_buyLongTail_v3_inputFee_matchesQuoter();
        uint256 amountIn = _bal(JEPA, user) / 4;
        uint256 mid = _quoteV3(_v3(JEPA, WETH), amountIn);
        uint256 quoted = _quoteV4(true, mid - mid * 30 / 10_000);
        U.UniversalSwapQuote memory q =
            _q(JEPA, v4Token, amountIn, _two(_leg3(_v3(JEPA, WETH), JEPA, WETH), _leg4(true, WETH, v4Token)), quoted * 99 / 100);
        (uint256 out,) = _swap(q);
        assertEq(out, quoted);
        _assertClean();
    }

    function test_fork_v4_poolManagerSelectorsPresent() public onlyFork {
        bytes memory code = V4_POOL_MANAGER.code;
        assertGt(code.length, 10_000);
        bytes4[5] memory sels = [bytes4(0x48c89491), 0xf3cd914c, 0xa5841194, 0x11da60b4, 0x0b0d9c09];
        for (uint256 i = 0; i < sels.length; ++i) assertTrue(_hasPush4(code, sels[i]), "PoolManager selector missing");
    }

    function _hasPush4(bytes memory code, bytes4 sel) internal pure returns (bool) {
        for (uint256 i = 0; i + 4 < code.length; ++i) {
            if (code[i] == 0x63 && bytes4(abi.encodePacked(code[i + 1], code[i + 2], code[i + 3], code[i + 4])) == sel) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- token-risk probe (etched, never deployed)

    function _probe() internal returns (OmegaTokenRiskProbe p) {
        address at = address(uint160(uint256(keccak256("omega.token-risk-probe"))));
        vm.etch(at, type(OmegaTokenRiskProbe).runtimeCode);
        vm.deal(at, 1 ether);
        p = OmegaTokenRiskProbe(payable(at));
    }

    function test_fork_probe_realLongTail_v3_roundTrip() public onlyFork {
        OmegaTokenRiskProbe.Result memory r = _probe().probeV3(WETH, SWAP_ROUTER02, JEPA, _v3(WETH, JEPA), _v3(JEPA, WETH), 0.001 ether);
        assertTrue(r.buyOk && r.sellOk && r.transferOk, "JEPA buys, moves and sells");
        assertEq(r.bought, r.reportedBuy, "no buy tax");
        assertEq(r.transferReceived, r.transferSent, "no transfer tax");
        emit log_named_uint("probe JEPA sold back for (wei, of 1e15 in, 90% sold)", r.soldFor);
    }

    function test_fork_probe_realLongTail_v4_roundTrip() public onlyFork withV4Pool {
        OmegaTokenRiskProbe.Result memory r = _probe().probeV4Native(V4_POOL_MANAGER, _v4Key(), 0.001 ether);
        assertTrue(r.buyOk && r.sellOk, "v4 token buys and sells");
        assertEq(r.bought, r.reportedBuy);
    }
}
