// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";
import {OmegaTransferFeeRouter} from "../../../src/fees/OmegaTransferFeeRouter.sol";
import {OmegaUniversalSwapAdapter} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {IPQVerifier} from "../../../src/vault/IPQVerifier.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IERC20RT4 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

interface IWETHRT4 {
    function deposit() external payable;
}

/// Live addresses (contracts/deployments/4663/omega.json). Nothing is etched: every call below runs the bytecode
/// that is deployed on Robinhood Chain, on a local fork.
library Live {
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    RevenueRouter internal constant ROUTER = RevenueRouter(payable(0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2));
    OmegaFeeConfig internal constant FEE_CONFIG = OmegaFeeConfig(0x63380b032F05Cfe174beb0e70C843870C8F67aD2);
    OmegaTransferFeeRouter internal constant TRANSFER =
        OmegaTransferFeeRouter(payable(0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b));
    OmegaUniversalSwapAdapter internal constant UNI =
        OmegaUniversalSwapAdapter(payable(0xdD17F1512e0613557eC0df630fC0ecFc8C747250));
    OmegaSwapFeeAdapter internal constant SFA = OmegaSwapFeeAdapter(0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076);
    address internal constant MLDSA = 0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant V2_FACTORY = 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f;
    address internal constant PONS_V2_VENUE = 0x1728A467904525084b0759793DAA34ccf7793D20;
    address internal constant SINK_PRIVACY = 0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a;
    address internal constant SINK_BRIDGE = 0x187fd516686b65EdE81816F37dbA2091F4df2052;
    address internal constant SINK_PAYMENTS = 0xb5f35AA91708c4F545b3510ADAeb8b334f443A69;
}

/// Synthetic attacker. Every entry point is a permissionless path into the live core.
contract RT4LiveHandler is Test {
    address[3] internal attackers = [makeAddr("rt4-atk-1"), makeAddr("rt4-atk-2"), makeAddr("rt4-atk-3")];
    address public victim;
    uint256 internal victimKey;
    uint256 public victimWethSpentLegit; // WETH the victim really signed away (executed signed quotes)
    uint256 public calls;
    uint256 public successes;
    bytes32[] public receiptKeys;
    mapping(bytes32 => bool) internal seen;

    constructor(address v, uint256 vk) {
        victim = v;
        victimKey = vk;
        for (uint256 i = 0; i < 3; i++) vm.deal(attackers[i], 1_000 ether);
    }

    function _atk(uint256 s) internal view returns (address) {
        return attackers[s % 3];
    }

    function _note(bool ok) internal {
        calls++;
        if (ok) successes++;
    }

    function _sink(uint256 s) internal pure returns (address) {
        uint256 i = s % 3;
        return i == 0 ? Live.SINK_PRIVACY : i == 1 ? Live.SINK_BRIDGE : Live.SINK_PAYMENTS;
    }

    // --- fee intake: donate to a sink and flush it (real receipts in the live collector)
    function donateAndFlush(uint256 s, uint96 amount, bool weth) public {
        address a = _atk(s);
        address sink = _sink(s >> 8);
        amount = uint96(bound(amount, 1, 5 ether));
        vm.startPrank(a);
        if (weth) {
            IWETHRT4(Live.WETH).deposit{value: amount}();
            IERC20RT4(Live.WETH).transfer(sink, amount);
        } else {
            (bool ok0,) = sink.call{value: amount}("");
            ok0;
        }
        (bool ok, bytes memory ret) = sink.call(abi.encodeCall(OmegaFeeSink.flush, (weth ? Live.WETH : address(0))));
        vm.stopPrank();
        _note(ok);
        if (ok) {
            bytes32 k = abi.decode(ret, (bytes32));
            if (!seen[k]) {
                seen[k] = true;
                receiptKeys.push(k);
            }
        }
    }

    // --- public / stealth sends through the live router (fee taken by the live config)
    function sendViaOmega(uint256 s, uint96 amount, bool weth, address to) public {
        address a = _atk(s);
        amount = uint96(bound(amount, 1, 10 ether));
        if (to == address(0) || to.code.length != 0 || to == victim) to = attackers[(s + 1) % 3];
        vm.startPrank(a);
        bool ok;
        if (weth) {
            IWETHRT4(Live.WETH).deposit{value: amount}();
            IERC20RT4(Live.WETH).approve(address(Live.TRANSFER), amount);
            (ok,) = address(Live.TRANSFER).call(
                abi.encodeCall(OmegaTransferFeeRouter.send, (Live.WETH, amount, to, 100, uint64(block.timestamp + 60)))
            );
        } else {
            (ok,) = address(Live.TRANSFER).call{value: amount}(
                abi.encodeCall(OmegaTransferFeeRouter.send, (address(0), amount, to, 100, uint64(block.timestamp + 60)))
            );
        }
        vm.stopPrank();
        _note(ok);
    }

    // --- direct attacks on the collector: intake as a non-adapter, refunds, releases, router binding
    function attackCollector(uint256 s, uint256 keyIdx, bytes32 rid, uint96 amount) public {
        address a = _atk(s);
        bytes32 key = receiptKeys.length == 0 ? rid : receiptKeys[keyIdx % receiptKeys.length];
        vm.startPrank(a);
        (bool ok1,) = address(Live.COLLECTOR).call{value: amount % 1 ether}(
            abi.encodeCall(FeeCollector.collect, (Live.SINK_BRIDGE == a ? bytes32(0) : bytes32(uint256(1)), rid, address(0), amount % 1 ether))
        );
        (bool ok2,) = address(Live.COLLECTOR).call(abi.encodeCall(FeeCollector.refund, (key, a)));
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = key;
        (bool ok3,) = address(Live.COLLECTOR).call(
            abi.encodeCall(FeeCollector.releaseForSettlement, (address(0), keys, block.timestamp, 1))
        );
        (bool ok4,) = address(Live.COLLECTOR).call(abi.encodeCall(FeeCollector.bindRouter, (a)));
        (bool ok5,) = address(Live.COLLECTOR).call(abi.encodeCall(FeeCollector.registerProduct, (bytes32(uint256(7)), a, rid)));
        (bool ok6,) = address(Live.COLLECTOR).call(abi.encodeCall(FeeCollector.pause, ()));
        vm.stopPrank();
        _note(ok1 || ok2 || ok3 || ok4 || ok5 || ok6);
        require(!(ok1 || ok2 || ok3 || ok4 || ok5 || ok6), "attacker call to the collector succeeded");
    }

    // --- permissionless settlement with arbitrary key batches (reverts until the founder binds the executor)
    function settle(uint256 s, uint256 n, bool weth) public {
        uint256 len = receiptKeys.length;
        if (len == 0) return;
        n = bound(n, 1, len < 8 ? len : 8);
        bytes32[] memory keys = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) keys[i] = receiptKeys[(s + i) % len];
        vm.prank(_atk(s));
        (bool ok,) = address(Live.ROUTER).call(abi.encodeCall(RevenueRouter.settle, (weth ? Live.WETH : Live.NATIVE, keys)));
        _note(ok);
    }

    // --- governance surface from attackers (must all fail) and permissionless appliers (may succeed)
    function attackFeeConfig(uint256 s, bytes32 product, uint16 bps) public {
        address a = _atk(s);
        vm.startPrank(a);
        (bool ok1,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.setFee, (product, bps)));
        (bool ok2,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.zeroAll, ()));
        (bool ok3,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.cancelFee, (product)));
        (bool ok4,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.setTimelock, (uint64(1 days))));
        (bool ok5,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.addStable, (a)));
        (bool ok6,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.acceptOwnership, ()));
        (bool ok7,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.transferOwnership, (a)));
        // permissionless: may succeed only for something the owner queued
        (bool ok8,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.applyFee, (product)));
        (bool ok9,) = address(Live.FEE_CONFIG).call(abi.encodeCall(OmegaFeeConfig.applyTimelock, ()));
        vm.stopPrank();
        require(!(ok1 || ok2 || ok3 || ok4 || ok5 || ok6 || ok7), "attacker changed the fee config");
        _note(ok8 || ok9);
    }

    // --- try to spend the victim's approvals: forged and replayed/modified signed quotes on both swap adapters
    function stealViaUniversal(uint256 s, uint96 amount, uint256 nonce, bytes32 r, bytes32 sv, bool modify) public {
        amount = uint96(bound(amount, 1e9, 1 ether));
        OmegaUniversalSwapAdapter.UniversalSwapQuote memory q = _uniQuote(victim, amount, nonce, victim);
        bytes memory sig;
        if (modify) {
            sig = _signUni(q); // the victim signed THIS quote ...
            q.recipient = _atk(s); // ... the attacker redirects the output
        } else {
            sig = abi.encodePacked(r, sv, uint8(27 + (s % 2)));
        }
        vm.prank(_atk(s));
        (bool ok,) = address(Live.UNI).call(abi.encodeCall(OmegaUniversalSwapAdapter.swap, (q, sig)));
        _note(ok);
        require(!ok, "victim funds moved without the victim's exact signature");
    }

    function stealViaSwapFeeAdapter(uint256 s, uint96 amount, uint256 nonce, bytes32 r, bytes32 sv) public {
        amount = uint96(bound(amount, 1e9, 1 ether));
        uint16 bps = Live.SFA.FEE_BPS();
        OmegaSwapFeeAdapter.SwapQuote memory q = OmegaSwapFeeAdapter.SwapQuote({
            user: victim,
            router: Live.SWAP_ROUTER02,
            tokenIn: Live.WETH,
            tokenOut: Live.USDG,
            poolFee: 500,
            amountIn: amount,
            feeBps: bps,
            feeAmount: uint256(amount) * bps / 10_000,
            minAmountOut: 1,
            recipient: _atk(s),
            nonce: nonce,
            deadline: uint64(block.timestamp + 60)
        });
        vm.prank(_atk(s));
        (bool ok,) = address(Live.SFA).call(abi.encodeCall(OmegaSwapFeeAdapter.swap, (q, abi.encodePacked(r, sv, uint8(27 + (s % 2))))));
        _note(ok);
        require(!ok, "victim funds moved through the swap fee adapter without a signature");
    }

    // --- a relayer executes a quote the victim really signed (legit; output to the victim)
    function relayVictimQuote(uint256 s, uint96 amount, uint256 nonce) public {
        amount = uint96(bound(amount, 1e12, 0.05 ether));
        if (IERC20RT4(Live.WETH).balanceOf(victim) < amount) return;
        OmegaUniversalSwapAdapter.UniversalSwapQuote memory q = _uniQuote(victim, amount, nonce, victim);
        bytes memory sig = _signUni(q);
        vm.prank(_atk(s));
        (bool ok,) = address(Live.UNI).call(abi.encodeCall(OmegaUniversalSwapAdapter.swap, (q, sig)));
        _note(ok);
        if (ok) victimWethSpentLegit += amount;
        // replay of the same signed quote must fail
        vm.prank(_atk(s + 1));
        (bool again,) = address(Live.UNI).call(abi.encodeCall(OmegaUniversalSwapAdapter.swap, (q, sig)));
        require(!again, "signed quote executed twice");
    }

    // --- attacker swaps with own funds through the live adapter (exercises fees, venues and clean-balance checks)
    function attackerSwap(uint256 s, uint96 amount) public {
        address a = _atk(s);
        amount = uint96(bound(amount, 1e12, 2 ether));
        vm.startPrank(a);
        IWETHRT4(Live.WETH).deposit{value: amount}();
        IERC20RT4(Live.WETH).approve(address(Live.UNI), amount);
        OmegaUniversalSwapAdapter.UniversalSwapQuote memory q = _uniQuote(a, amount, uint256(keccak256(abi.encode(s, amount))), a);
        (bool ok,) = address(Live.UNI).call(abi.encodeCall(OmegaUniversalSwapAdapter.swap, (q, "")));
        IERC20RT4(Live.WETH).approve(address(Live.UNI), 0);
        vm.stopPrank();
        _note(ok);
    }

    // --- the live ML-DSA-65 verifier against garbage of the right sizes
    function forgeMldsa(bytes32 seed) public {
        bytes memory pk = new bytes(1952);
        bytes memory sig = new bytes(3309);
        for (uint256 i = 0; i < 1952; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            assembly { mstore(add(add(pk, 32), i), w) }
        }
        for (uint256 i = 0; i < 3296; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i, 1));
            assembly { mstore(add(add(sig, 32), i), w) }
        }
        (bool ok, bytes memory ret) = Live.MLDSA.staticcall{gas: 30_000_000}(
            abi.encodeCall(IPQVerifier.verify, (pk, abi.encodePacked(seed), sig))
        );
        _note(ok);
        require(!ok || !abi.decode(ret, (bool)), "garbage ML-DSA signature accepted");
    }

    function warp(uint32 dt) public {
        vm.warp(block.timestamp + bound(dt, 1, 3 days));
        vm.roll(block.number + 1);
    }

    // ----------------------------------------------------------------- helpers
    function _uniQuote(address user, uint256 amount, uint256 nonce, address recipient)
        internal
        view
        returns (OmegaUniversalSwapAdapter.UniversalSwapQuote memory q)
    {
        OmegaUniversalSwapAdapter.Leg[] memory legs = new OmegaUniversalSwapAdapter.Leg[](1);
        legs[0] = OmegaUniversalSwapAdapter.Leg({
            kind: 0,
            venue: Live.SWAP_ROUTER02,
            tokenIn: Live.WETH,
            tokenOut: Live.USDG,
            data: abi.encodePacked(Live.WETH, uint24(500), Live.USDG)
        });
        q.user = user;
        q.tokenIn = Live.WETH;
        q.tokenOut = Live.USDG;
        q.amountIn = amount;
        q.legs = legs;
        q.feeToken = Live.WETH;
        q.feeBps = Live.UNI.currentFeeBps(Live.WETH, Live.USDG);
        q.minAmountOut = 1;
        q.recipient = recipient;
        q.nonce = nonce;
        q.deadline = uint64(block.timestamp + 60);
    }

    function _signUni(OmegaUniversalSwapAdapter.UniversalSwapQuote memory q) internal view returns (bytes memory) {
        bytes32 h = this.uniHash(q);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(victimKey, h);
        return abi.encodePacked(r, s, v);
    }

    function uniHash(OmegaUniversalSwapAdapter.UniversalSwapQuote calldata q) external view returns (bytes32) {
        return Live.UNI.quoteHash(q);
    }

    function receiptCount() external view returns (uint256) {
        return receiptKeys.length;
    }
}

/// @title Red team round 4: invariant campaign against the LIVE core bytecode on a fork of Robinhood Chain 4663.
/// @notice Opt-in: OMEGA_FORK=1 OMEGA_FORK_RPC=http://127.0.0.1:<anvil fork of 4663> forge test --match-path
///         'test/redteam4/live/*'. Skipped without OMEGA_FORK. Synthetic accounts only; nothing is broadcast. The only
///         state set up on the fork is what anyone can do on mainnet after the public timelocks: time is warped past
///         the venue/router eta and the permissionless enableVenue / enableRouter are called, so swaps are live.
contract RT4LiveInvariantForkTest is Test {
    RT4LiveHandler internal h;
    bool internal forked;
    address internal victim;
    uint256 internal victimKey;
    uint256 internal victimEth0;
    uint256 internal victimWeth0;
    uint256 internal victimUsdg0;

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663 && address(Live.COLLECTOR).code.length != 0, "not a fork of the live core");
        forked = true;

        // public timelocks pass; anyone enables the proposed venues and router
        vm.warp(1797528443 + 1 hours); // all six venue etas (17 Dec 2026 ~17:28 UTC) and the router eta have passed
        address[6] memory venues = [
            Live.SWAP_ROUTER02,
            Live.POOL_MANAGER,
            Live.V2_FACTORY,
            0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc,
            0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044,
            Live.PONS_V2_VENUE
        ];
        for (uint256 i = 0; i < 6; i++) {
            if (!Live.UNI.venueEnabled(venues[i])) Live.UNI.enableVenue(venues[i]);
        }
        if (!Live.SFA.routerEnabled(Live.SWAP_ROUTER02) && Live.SFA.routerEta(Live.SWAP_ROUTER02) != 0) {
            Live.SFA.enableRouter(Live.SWAP_ROUTER02);
        }

        // victim: holds ETH and WETH and has given max approvals to every live contract that can pull tokens
        (victim, victimKey) = makeAddrAndKey("rt4-victim");
        vm.deal(victim, 50 ether);
        vm.startPrank(victim);
        IWETHRT4(Live.WETH).deposit{value: 20 ether}();
        IERC20RT4(Live.WETH).approve(address(Live.UNI), type(uint256).max);
        IERC20RT4(Live.WETH).approve(address(Live.SFA), type(uint256).max);
        IERC20RT4(Live.WETH).approve(address(Live.TRANSFER), type(uint256).max);
        vm.stopPrank();
        victimEth0 = victim.balance;
        victimWeth0 = IERC20RT4(Live.WETH).balanceOf(victim);
        victimUsdg0 = IERC20RT4(Live.USDG).balanceOf(victim);

        h = new RT4LiveHandler(victim, victimKey);
        targetContract(address(h));
        // fixed sender: random senders make the fuzzer fetch unknown accounts from the fork's upstream RPC, which keeps
        // only recent state (the attackers inside the handler are synthetic and funded by the handler)
        targetSender(address(0xA77AC4E5));
        bytes4[] memory sel = new bytes4[](11);
        sel[0] = RT4LiveHandler.donateAndFlush.selector;
        sel[1] = RT4LiveHandler.sendViaOmega.selector;
        sel[2] = RT4LiveHandler.attackCollector.selector;
        sel[3] = RT4LiveHandler.settle.selector;
        sel[4] = RT4LiveHandler.attackFeeConfig.selector;
        sel[5] = RT4LiveHandler.stealViaUniversal.selector;
        sel[6] = RT4LiveHandler.stealViaSwapFeeAdapter.selector;
        sel[7] = RT4LiveHandler.relayVictimQuote.selector;
        sel[8] = RT4LiveHandler.attackerSwap.selector;
        sel[9] = RT4LiveHandler.warp.selector;
        sel[10] = RT4LiveHandler.forgeMldsa.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function invariant_live_feeCapEveryProduct() public onlyFork {
        bytes32[] memory p = Live.FEE_CONFIG.products();
        for (uint256 i = 0; i < p.length; i++) {
            assertLe(Live.FEE_CONFIG.feeBps(p[i]), 100);
            (uint16 q,) = Live.FEE_CONFIG.pendingFee(p[i]);
            assertLe(q, 100);
        }
    }

    function invariant_live_collectorConservationAndBacking() public onlyFork {
        address[3] memory assets = [Live.NATIVE, Live.WETH, Live.USDG];
        for (uint256 i = 0; i < 3; i++) {
            FeeCollector.AssetTotals memory t = Live.COLLECTOR.totals(assets[i]);
            assertEq(t.received, t.pending + t.settled + t.refunded, "conservation");
            uint256 bal = assets[i] == Live.NATIVE
                ? address(Live.COLLECTOR).balance
                : IERC20RT4(assets[i]).balanceOf(address(Live.COLLECTOR));
            assertGe(bal, t.pending, "backing");
        }
    }

    function invariant_live_victimOnlyLosesWhatItSigned() public onlyFork {
        assertGe(victim.balance, victimEth0, "victim ETH taken");
        assertGe(IERC20RT4(Live.WETH).balanceOf(victim) + h.victimWethSpentLegit(), victimWeth0, "victim WETH taken");
        assertGe(IERC20RT4(Live.USDG).balanceOf(victim), victimUsdg0, "victim USDG taken");
    }

    function invariant_live_rolesAndWiringUnchanged() public onlyFork {
        assertEq(Live.FEE_CONFIG.owner(), Live.FOUNDER);
        assertEq(Live.FEE_CONFIG.guardian(), Live.FOUNDER);
        assertEq(Live.FEE_CONFIG.pendingOwner(), address(0));
        assertEq(Live.COLLECTOR.router(), address(Live.ROUTER));
        assertFalse(Live.COLLECTOR.paused());
        assertTrue(Live.COLLECTOR.hasRole(Live.COLLECTOR.DEFAULT_ADMIN_ROLE(), Live.FOUNDER));
    }

    function invariant_live_noFundsParkedInPassThroughContracts() public onlyFork {
        address[3] memory pass = [address(Live.UNI), address(Live.TRANSFER), address(Live.SFA)];
        for (uint256 i = 0; i < 3; i++) {
            assertEq(IERC20RT4(Live.WETH).balanceOf(pass[i]), 0, "WETH parked");
            assertEq(IERC20RT4(Live.USDG).balanceOf(pass[i]), 0, "USDG parked");
            assertEq(pass[i].balance, 0, "ETH parked");
        }
    }

    function afterInvariant() public view {
        if (!forked) return;
        // the campaign must have exercised the live paths, not only reverted
        assertGt(h.calls(), 0);
    }

    function test_fork_RT4_liveSetupSanity() public onlyFork {
        assertTrue(Live.UNI.venueEnabled(Live.SWAP_ROUTER02));
        h.attackerSwap(1, 0.01 ether);
        h.donateAndFlush(2, 0.01 ether, false);
        h.relayVictimQuote(3, 0.01 ether, 42);
        assertEq(h.victimWethSpentLegit(), 0.01 ether, "legit relayed quote did not execute");
        assertGt(h.successes(), 2);
    }
}
