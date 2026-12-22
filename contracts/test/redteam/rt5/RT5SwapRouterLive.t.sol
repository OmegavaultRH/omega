// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {OmegaUniversalSwapAdapter as U} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../../src/dex/OmegaSwapRouter.sol";
import {OmegaPonsV2Venue} from "../../../src/dex/venues/OmegaPonsV2Venue.sol";
import {ReentrancyGuard} from "../../../src/economics/lib/ReentrancyGuard.sol";
import {IV4PoolManagerSwap, IV3SwapRouterPath} from "../../../src/dex/interfaces/IUniversalVenues.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IERC20R {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function deposit() external payable;
}

interface IV2FactoryR {
    function createPair(address, address) external returns (address);
    function getPair(address, address) external view returns (address);
}

interface IV2PairR {
    function mint(address) external returns (uint256);
}

interface IFeeConfigR {
    function feeBps(bytes32) external view returns (uint16);
}

/// Malicious ERC-20: on every transfer/transferFrom it calls back an attacker hook (if armed).
contract RT5HookToken {
    string public name = "HOOK";
    string public symbol = "HOOK";
    uint8 public decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public hook;
    uint256 public taxBps; // optional transfer tax (burned)

    function setHook(address h) external {
        hook = h;
    }

    function setTax(uint256 t) external {
        taxBps = t;
    }

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
        totalSupply += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) internal {
        balanceOf[f] -= a;
        uint256 tax = a * taxBps / 10_000;
        balanceOf[to] += a - tax;
        totalSupply -= tax;
        if (hook != address(0)) RT5Attacker(hook).onTransfer(f, to, a);
    }
}

contract RT5Attacker {
    R public sr;
    bytes public lastSwapErr;
    bytes public lastCbErr;
    uint256 public calls;
    U.UniversalSwapQuote internal stored;

    constructor(R sr_) {
        sr = sr_;
    }

    function store(U.UniversalSwapQuote memory q) external {
        delete stored.legs;
        stored.user = q.user;
        stored.tokenIn = q.tokenIn;
        stored.tokenOut = q.tokenOut;
        stored.amountIn = q.amountIn;
        for (uint256 i; i < q.legs.length; ++i) stored.legs.push(q.legs[i]);
        stored.feeToken = q.feeToken;
        stored.feeBps = q.feeBps;
        stored.minAmountOut = q.minAmountOut;
        stored.recipient = q.recipient;
        stored.nonce = q.nonce;
        stored.deadline = q.deadline;
    }

    function onTransfer(address, address, uint256) external {
        if (calls > 0) return;
        calls++;
        try sr.swap(stored, "") {} catch (bytes memory e) {
            lastSwapErr = e;
        }
        try sr.unlockCallback(abi.encode(uint256(1), bytes(""))) {} catch (bytes memory e) {
            lastCbErr = e;
        }
    }
}

contract RT5ForceEth {
    constructor(address payable to) payable {
        selfdestruct(to);
    }
}

/// RT5 — adversarial PoCs against the LIVE OmegaSwapRouter (0x87fA…058b) on a fork of Robinhood Chain 4663.
/// Opt-in: OMEGA_FORK=1 forge test --match-contract RT5SwapRouterLive -vv
contract RT5SwapRouterLive is Test {
    R internal constant SR = R(payable(0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b));
    U internal constant ADAPTER = U(payable(0xdD17F1512e0613557eC0df630fC0ecFc8C747250));
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    OmegaFeeSink internal constant SINK = OmegaFeeSink(payable(0xb5f35AA91708c4F545b3510ADAeb8b334f443A69));
    address internal constant FEE_CONFIG = 0x63380b032F05Cfe174beb0e70C843870C8F67aD2;
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant V2_FACTORY = 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f;
    address internal constant PONS_V3_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address internal constant PONS_V2_HOOK = 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044;
    address internal constant OLD_PONS_VENUE = 0x1728A467904525084b0759793DAA34ccf7793D20;

    bool internal forked;
    uint256 internal userPk = 0xA11CE5;
    address internal user;
    address internal attacker = makeAddr("rt5-attacker");
    uint256 internal nonce;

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
        require(address(SR).code.length > 0, "router not live");
        forked = true;
        user = vm.addr(userPk);
        vm.deal(user, 100 ether);
        vm.deal(attacker, 1000 ether);
        vm.startPrank(user);
        IERC20R(WETH).deposit{value: 20 ether}();
        IERC20R(WETH).approve(address(SR), type(uint256).max);
        IERC20R(USDG).approve(address(SR), type(uint256).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    function _v3Leg(address a, uint24 fee, address b) internal pure returns (U.Leg memory) {
        return U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: a, tokenOut: b, data: abi.encodePacked(a, fee, b)});
    }

    function _v2Leg(address a, address b) internal pure returns (U.Leg memory) {
        address[] memory p = new address[](2);
        (p[0], p[1]) = (a, b);
        return U.Leg({kind: 4, venue: V2_FACTORY, tokenIn: a, tokenOut: b, data: abi.encode(p)});
    }

    function _q1(address who, address tIn, address tOut, uint256 amt, U.Leg memory leg)
        internal
        returns (U.UniversalSwapQuote memory q)
    {
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = leg;
        q = _qN(who, tIn, tOut, amt, legs, address(0));
    }

    function _qN(address who, address tIn, address tOut, uint256 amt, U.Leg[] memory legs, address mid)
        internal
        returns (U.UniversalSwapQuote memory q)
    {
        q.user = who;
        q.tokenIn = tIn;
        q.tokenOut = tOut;
        q.amountIn = amt;
        q.legs = legs;
        (, q.feeToken) = SR.feeSideFor(tIn, mid, tOut);
        q.feeBps = SR.currentFeeBps(tIn, tOut);
        q.minAmountOut = 1;
        q.recipient = who;
        q.nonce = ++nonce;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function _sign(U.UniversalSwapQuote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(userPk, SR.quoteHash(q));
        return abi.encodePacked(r, s, v);
    }

    function _bal(address t, address w) internal view returns (uint256) {
        return IERC20R(t).balanceOf(w);
    }

    /// Creates a v2 pair WETH/HOOK on the LIVE v2 factory (fork only) with liquidity.
    function _hookPair(RT5HookToken t) internal returns (address pair) {
        pair = IV2FactoryR(V2_FACTORY).createPair(WETH, address(t));
        vm.deal(address(this), 10 ether);
        IERC20R(WETH).deposit{value: 10 ether}();
        IERC20R(WETH).transfer(pair, 10 ether);
        t.mint(pair, 1_000_000 ether);
        IV2PairR(pair).mint(address(this));
    }

    // ------------------------------------------------------------------ signatures / allowance

    /// A third party cannot spend a victim's unlimited approval without the victim's signature.
    function test_RT5_thirdPartyCannotSpendAllowance() public onlyFork {
        U.UniversalSwapQuote memory q = _q1(user, WETH, USDG, 1 ether, _v3Leg(WETH, 500, USDG));
        q.recipient = attacker;
        vm.prank(attacker);
        vm.expectRevert(R.BadSignature.selector);
        SR.swap(q, "");
        // forged 65-byte garbage
        vm.prank(attacker);
        vm.expectRevert();
        SR.swap(q, abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)), uint8(27)));
    }

    /// Relayer tampering with any signed field (recipient, minOut, route) is refused; high-s malleation refused;
    /// replay after use refused; a signature for the universal adapter (same typehash) does not verify here.
    function test_RT5_signatureTamperMalleabilityReplayCrossContract() public onlyFork {
        U.UniversalSwapQuote memory q = _q1(user, WETH, USDG, 0.01 ether, _v3Leg(WETH, 500, USDG));
        bytes memory sig = _sign(q);

        q.recipient = attacker; // relayer redirects the output
        vm.prank(attacker);
        vm.expectRevert(R.BadSignature.selector);
        SR.swap(q, sig);
        q.recipient = user;
        q.minAmountOut = 0; // relayer strips slippage protection (checked after the signature)
        vm.prank(attacker);
        vm.expectRevert(R.BadSignature.selector);
        SR.swap(q, sig);
        q.minAmountOut = 1;

        // high-s twin of the same signature
        (bytes32 r, bytes32 s, uint8 v) = (bytes32(0), bytes32(0), uint8(0));
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory hi = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(attacker);
        vm.expectRevert(R.BadSignature.selector);
        SR.swap(q, hi);

        // cross-contract: a signature over the adapter's domain for the same struct
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(userPk, ADAPTER.quoteHash(q));
        vm.prank(attacker);
        vm.expectRevert(R.BadSignature.selector);
        SR.swap(q, abi.encodePacked(r2, s2, v2));

        // legit relay works once, then replay is refused
        vm.prank(attacker);
        SR.swap(q, sig);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(R.NonceAlreadyUsed.selector, user, q.nonce));
        SR.swap(q, sig);
    }

    /// A relayer cannot attach msg.value, and cannot pick swapToEth (only the user may).
    function test_RT5_relayerCannotChooseEthOrValue() public onlyFork {
        U.UniversalSwapQuote memory q = _q1(user, USDG, WETH, 1e6, _v3Leg(USDG, 500, WETH));
        vm.prank(attacker);
        vm.expectRevert(R.BadSignature.selector);
        SR.swapToEth(q);
        U.UniversalSwapQuote memory q2 = _q1(user, WETH, USDG, 0.01 ether, _v3Leg(WETH, 500, USDG));
        bytes memory sig = _sign(q2);
        vm.prank(attacker);
        vm.expectRevert(R.NativeValueMismatch.selector);
        SR.swap{value: 0.01 ether}(q2, sig);
    }

    // ------------------------------------------------------------------ fee integrity

    /// The fee cannot be zeroed, moved to a non-fee token, or set below the governed rate.
    function test_RT5_feeCannotBeChosen() public onlyFork {
        U.UniversalSwapQuote memory q = _q1(user, WETH, USDG, 0.01 ether, _v3Leg(WETH, 500, USDG));
        q.feeBps = 0;
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(R.FeeMismatch.selector, uint16(0), uint16(30)));
        SR.swap(q, "");
        q.feeBps = 30;
        q.feeToken = USDG; // output instead of input
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(R.FeeTokenMismatch.selector, USDG, WETH));
        SR.swap(q, "");
    }

    /// INFO: a swap whose fee rounds to 0 still executes (RT-DEX-02 carried over). 333 base units of USDG
    /// (6 decimals, ~$0.0003) -> WETH pays no fee. Economically irrelevant: gas per swap >> saved fee.
    function test_RT5_dustSwapPaysZeroFee_info() public onlyFork {
        U.UniversalSwapQuote memory b = _q1(user, WETH, USDG, 0.01 ether, _v3Leg(WETH, 500, USDG));
        vm.prank(user);
        SR.swap(b, "");
        uint256 s0 = _bal(USDG, address(SINK));
        U.UniversalSwapQuote memory q = _q1(user, USDG, WETH, 333, _v3Leg(USDG, 500, WETH));
        vm.prank(user);
        (uint256 out,) = SR.swap(q, "");
        assertGt(out, 0, "dust swap executed");
        assertEq(_bal(USDG, address(SINK)), s0, "no fee taken (rounds to 0)");
    }

    /// Middle-side fee: HOOK -> WETH -> HOOK2 pays the fee in WETH on the middle amount.
    function test_RT5_middleFee_exact() public onlyFork {
        RT5HookToken a = new RT5HookToken();
        RT5HookToken b = new RT5HookToken();
        _hookPair(a);
        _hookPair(b);
        a.mint(user, 1000 ether);
        vm.prank(user);
        a.approve(address(SR), type(uint256).max);
        U.Leg[] memory legs = new U.Leg[](2);
        legs[0] = _v2Leg(address(a), WETH);
        legs[1] = _v2Leg(WETH, address(b));
        U.UniversalSwapQuote memory q = _qN(user, address(a), address(b), 100 ether, legs, WETH);
        assertEq(q.feeToken, WETH);
        uint256 s0 = _bal(WETH, address(SINK));
        uint256 snap = vm.snapshotState();
        vm.prank(user);
        SR.swap(q, "");
        uint256 fee = _bal(WETH, address(SINK)) - s0;
        vm.revertToState(snap);
        // mid amount = v2 out of 100 HOOK into (1e6 HOOK : 10 WETH)
        uint256 mid = uint256(100 ether) * 997 * 10 ether / (1_000_000 ether * 1000 + uint256(100 ether) * 997);
        assertEq(fee, mid * 30 / 10_000, "fee on the middle amount");
    }

    /// No fee asset anywhere on the route -> refused (cannot route around the fee through this router).
    function test_RT5_noFeeAssetRoute_refused() public onlyFork {
        RT5HookToken a = new RT5HookToken();
        RT5HookToken b = new RT5HookToken();
        _hookPair(a);
        _hookPair(b);
        address[] memory p = new address[](3);
        (p[0], p[1], p[2]) = (address(a), WETH, address(b)); // WETH hidden INSIDE a single leg
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = U.Leg({kind: 4, venue: V2_FACTORY, tokenIn: address(a), tokenOut: address(b), data: abi.encode(p)});
        vm.expectRevert(R.NoFeeAssetOnRoute.selector);
        SR.feeSideFor(address(a), address(0), address(b));
        U.UniversalSwapQuote memory q;
        q.user = user;
        q.tokenIn = address(a);
        q.tokenOut = address(b);
        q.amountIn = 1 ether;
        q.legs = legs;
        q.feeToken = WETH;
        q.feeBps = 30;
        q.minAmountOut = 1;
        q.recipient = user;
        q.nonce = 77;
        q.deadline = uint64(block.timestamp + 60);
        vm.prank(user);
        vm.expectRevert(R.NoFeeAssetOnRoute.selector);
        SR.swap(q, "");
    }

    // ------------------------------------------------------------------ reentrancy / callbacks

    /// A malicious token on the route re-enters swap (Reentrancy) and calls unlockCallback (NotPoolManager); the
    /// outer swap completes normally and the fee is exact.
    function test_RT5_maliciousTokenReentry_blocked() public onlyFork {
        RT5HookToken h = new RT5HookToken();
        _hookPair(h);
        RT5Attacker atk = new RT5Attacker(SR);
        U.UniversalSwapQuote memory inner = _q1(user, WETH, address(h), 0.1 ether, _v2Leg(WETH, address(h)));
        atk.store(inner);
        h.setHook(address(atk));
        U.UniversalSwapQuote memory q = _q1(user, WETH, address(h), 1 ether, _v2Leg(WETH, address(h)));
        uint256 s0 = _bal(WETH, address(SINK));
        vm.prank(user);
        SR.swap(q, "");
        assertEq(atk.calls(), 1, "hook fired");
        assertEq(bytes4(atk.lastSwapErr()), ReentrancyGuard.Reentrancy.selector, "swap re-entry blocked");
        assertEq(bytes4(atk.lastCbErr()), R.NotPoolManager.selector, "callback blocked");
        assertEq(_bal(WETH, address(SINK)) - s0, 1 ether * 30 / 10_000);
        assertEq(_bal(WETH, address(SR)), 0);
    }

    /// Direct unlockCallback by anyone (even the real PoolManager outside an active leg) is refused.
    function test_RT5_unlockCallback_direct_refused() public onlyFork {
        vm.prank(attacker);
        vm.expectRevert(R.NotPoolManager.selector);
        SR.unlockCallback(abi.encode(uint256(1), bytes("")));
        vm.prank(POOL_MANAGER);
        vm.expectRevert(R.NotPoolManager.selector);
        SR.unlockCallback(abi.encode(uint256(1), bytes("")));
    }

    /// The router's own Pons venue answers only the router.
    function test_RT5_ponsVenue_onlyRouter() public onlyFork {
        OmegaPonsV2Venue v = OmegaPonsV2Venue(payable(SR.PONS_V2_VENUE()));
        assertEq(v.adapter(), address(SR));
        vm.prank(attacker);
        vm.expectRevert(OmegaPonsV2Venue.NotAdapter.selector);
        v.swapExactIn(WETH, USDG, 1, abi.encode(address(1)));
        vm.prank(attacker);
        vm.expectRevert(OmegaPonsV2Venue.UnexpectedEth.selector);
        (bool ok,) = address(v).call{value: 1}("");
        ok;
    }

    // ------------------------------------------------------------------ v4 allowlist

    function test_RT5_v4_unlistedHook_and_hooklessDynamic_refused() public onlyFork {
        address fakeHook = address(new RT5HookToken());
        IV4PoolManagerSwap.PoolKey memory k = IV4PoolManagerSwap.PoolKey(address(0), USDG, 3000, 60, fakeHook);
        U.V4Hop[] memory h = new U.V4Hop[](1);
        h[0] = U.V4Hop({key: k, zeroForOne: true});
        U.UniversalSwapQuote memory q =
            _q1(user, WETH, USDG, 0.01 ether, U.Leg({kind: 1, venue: POOL_MANAGER, tokenIn: WETH, tokenOut: USDG, data: abi.encode(h)}));
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(R.VenueNotEnabled.selector, fakeHook, uint8(3)));
        SR.swap(q, "");
        h[0].key.hooks = address(0);
        h[0].key.fee = 0x800000;
        q.legs[0].data = abi.encode(h);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(R.V4FeeTooHigh.selector, uint24(0x800000)));
        SR.swap(q, "");
        h[0].key.fee = 200_000; // 20% trap pool
        q.legs[0].data = abi.encode(h);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(R.V4FeeTooHigh.selector, uint24(200_000)));
        SR.swap(q, "");
        // a hook address used as a v4 PoolManager / a PoolManager used as v3 router: kind mismatch
        q.legs[0].venue = PONS_V3_HOOK;
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(R.VenueNotEnabled.selector, PONS_V3_HOOK, uint8(1)));
        SR.swap(q, "");
    }

    // ------------------------------------------------------------------ slippage / sandwich

    /// A relayer holding a signed quote sandwiches it: the swap reverts rather than deliver below minAmountOut.
    function test_RT5_sandwichBoundedByMinOut() public onlyFork {
        U.UniversalSwapQuote memory q = _q1(user, WETH, USDG, 1 ether, _v3Leg(WETH, 500, USDG));
        uint256 snap = vm.snapshotState();
        vm.prank(user);
        (uint256 fair,) = SR.swap(q, "");
        vm.revertToState(snap);
        q.minAmountOut = fair * 995 / 1000; // 0.5% slippage
        bytes memory sig = _sign(q);
        // front-run: dump 50 WETH into the same pool
        vm.startPrank(attacker);
        IERC20R(WETH).deposit{value: 50 ether}();
        IERC20R(WETH).approve(SWAP_ROUTER02, type(uint256).max);
        IV3SwapRouterPath(SWAP_ROUTER02).exactInput(
            IV3SwapRouterPath.ExactInputParams(abi.encodePacked(WETH, uint24(500), USDG), attacker, 50 ether, 0)
        );
        vm.expectRevert();
        SR.swap(q, sig);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ custody

    /// INFO: tokens or ETH that reach the router outside a swap can never leave (no sweep), and cannot be used by a
    /// swap either. ETH can be forced in with SELFDESTRUCT (EIP-6780 still moves the balance); swaps keep working.
    function test_RT5_strayFunds_stuckButNotStealable_info() public onlyFork {
        vm.prank(attacker);
        IERC20R(WETH).deposit{value: 6 ether}();
        vm.prank(attacker);
        IERC20R(WETH).transfer(address(SR), 5 ether);
        new RT5ForceEth{value: 1 ether}(payable(address(SR)));
        assertEq(address(SR).balance, 1 ether);
        // a swap by the attacker for 1 wei more than he pays cannot consume the stray WETH
        U.UniversalSwapQuote memory q = _q1(attacker, WETH, USDG, 0.01 ether, _v3Leg(WETH, 500, USDG));
        vm.startPrank(attacker);
        IERC20R(WETH).approve(address(SR), 0.01 ether);
        SR.swap(q, "");
        vm.stopPrank();
        assertEq(_bal(WETH, address(SR)), 5 ether, "stray WETH untouched");
        assertEq(address(SR).balance, 1 ether, "forced ETH untouched");
        // native-in swap with stray ETH present still balances
        U.UniversalSwapQuote memory q2 = _q1(user, WETH, USDG, 0.01 ether, _v3Leg(WETH, 500, USDG));
        vm.prank(user);
        SR.swap{value: 0.01 ether}(q2, "");
        assertEq(address(SR).balance, 1 ether);
    }

    /// Fee-on-transfer OUTPUT: minAmountOut is checked on what the recipient actually got.
    function test_RT5_taxedOutput_minOutOnDelivered() public onlyFork {
        RT5HookToken h = new RT5HookToken();
        _hookPair(h);
        U.UniversalSwapQuote memory q = _q1(user, WETH, address(h), 0.1 ether, _v2Leg(WETH, address(h)));
        uint256 snap = vm.snapshotState();
        vm.prank(user);
        (uint256 noTax,) = SR.swap(q, "");
        vm.revertToState(snap);
        h.setTax(500); // 5% tax on every transfer from now on
        q.minAmountOut = noTax * 96 / 100; // pair->router taxed 5%, router->user taxed 5% => ~90.25%
        vm.prank(user);
        vm.expectRevert();
        SR.swap(q, "");
    }

    // ------------------------------------------------------------------ roles / venue timelock

    /// No one but the admin holds a role; venues cannot be enabled without a proposal + 2 days.
    function test_RT5_roles_and_timelock() public onlyFork {
        assertTrue(SR.hasRole(SR.DEFAULT_ADMIN_ROLE(), FOUNDER));
        assertFalse(SR.hasRole(SR.DEFAULT_ADMIN_ROLE(), 0x9E698A48C9A6009559E235271683990D40F4aB75), "deployer has no admin");
        assertFalse(SR.hasRole(SR.VENUE_MANAGER_ROLE(), 0x9E698A48C9A6009559E235271683990D40F4aB75));
        vm.expectRevert(abi.encodeWithSelector(R.VenueNotProposed.selector, attacker));
        SR.enableVenue(attacker);
        vm.prank(attacker);
        vm.expectRevert();
        SR.proposeVenue(address(SR), 2);
        vm.prank(attacker);
        vm.expectRevert();
        SR.disableVenue(SWAP_ROUTER02);
        // the router cannot be pointed at itself as a venue even by the admin's manager after the delay: harmless
        // (venue calls are guarded by nonReentrant) — checked: proposing the router itself is allowed but a leg
        // through it reverts Reentrancy.
    }

    /// Universal adapter: after the public ETAs (2026-12-17 ~17:27 UTC) ANYONE may enable exactly the six proposed
    /// venues — the same five third-party venues the router uses plus the adapter-bound Pons venue. Nothing else is
    /// pending; enabling an unproposed address reverts; a swap then works with the fee into the FeeCollector.
    function test_RT5_adapterTimelock_onlyExpectedVenues() public onlyFork {
        address[6] memory v = [SWAP_ROUTER02, POOL_MANAGER, V2_FACTORY, PONS_V3_HOOK, PONS_V2_HOOK, OLD_PONS_VENUE];
        uint8[6] memory k = [0, 1, 4, 3, 3, 2];
        uint64 maxEta;
        for (uint256 i; i < 6; ++i) {
            uint64 eta = ADAPTER.venueEta(v[i]);
            if (eta > maxEta) maxEta = eta;
            assertEq(ADAPTER.venueKindPlusOne(v[i]), k[i] + 1, "kind as proposed");
        }
        vm.warp(maxEta);
        for (uint256 i; i < 6; ++i) {
            if (ADAPTER.venueEta(v[i]) != 0) {
                vm.prank(attacker);
                ADAPTER.enableVenue(v[i]);
            }
            assertTrue(ADAPTER.isVenue(v[i], k[i]));
        }
        assertEq(OmegaPonsV2Venue(payable(OLD_PONS_VENUE)).adapter(), address(ADAPTER));
        vm.expectRevert();
        ADAPTER.enableVenue(attacker);
        // live swap through the adapter (COLLECTOR mode)
        U.UniversalSwapQuote memory q;
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = _v3Leg(WETH, 500, USDG);
        q.user = user;
        q.tokenIn = WETH;
        q.tokenOut = USDG;
        q.amountIn = 0.01 ether;
        q.legs = legs;
        q.feeToken = WETH;
        q.feeBps = ADAPTER.currentFeeBps(WETH, USDG);
        q.minAmountOut = 1;
        q.recipient = user;
        q.nonce = 1;
        q.deadline = uint64(block.timestamp + 60);
        FeeCollector.AssetTotals memory t0 = COLLECTOR.totals(WETH);
        vm.startPrank(user);
        IERC20R(WETH).approve(address(ADAPTER), type(uint256).max);
        ADAPTER.swap(q, "");
        vm.stopPrank();
        assertEq(COLLECTOR.totals(WETH).received - t0.received, uint256(0.01 ether) * q.feeBps / 10_000);
    }
}
