// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";
import {BuybackReserve} from "../../../src/economics/BuybackReserve.sol";
import {OmegaUniversalSwapAdapter as U} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../../src/dex/OmegaSwapRouter.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IWethLive {
    function deposit() external payable;
    function withdraw(uint256) external;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// ETH recipient that unwraps some of its own WETH while the router pays it (RT6-R-01 on the live router).
contract RT6LiveInflatingRecipient {
    address internal immutable router;
    IWethLive internal immutable weth;

    constructor(address r, IWethLive w) payable {
        router = r;
        weth = w;
        w.deposit{value: msg.value}();
    }

    receive() external payable {
        if (msg.sender == router) weth.withdraw(0.01 ether);
    }
}

/// RT6 — read-only checks and one PoC against the LIVE router and core on a fork of Robinhood Chain 4663.
/// Opt-in: OMEGA_FORK=1 forge test --match-contract RT6LiveRouterFork -vv   (two forks, run sequentially)
contract RT6LiveRouterFork is Test {
    R internal constant SR = R(payable(0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b));
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    OmegaFeeSink internal constant SINK = OmegaFeeSink(payable(0xb5f35AA91708c4F545b3510ADAeb8b334f443A69));
    OmegaFeeConfig internal constant FEE_CONFIG = OmegaFeeConfig(0x63380b032F05Cfe174beb0e70C843870C8F67aD2);
    BuybackReserve internal constant RESERVE = BuybackReserve(payable(0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB));
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    address internal constant DEPLOYER = 0x9E698A48C9A6009559E235271683990D40F4aB75;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant V2_FACTORY = 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f;
    address internal constant PONS_V3_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address internal constant PONS_V2_HOOK = 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044;
    address internal constant ROUTER_PONS_VENUE = 0x97D011787039e203b92545da7418c44fD26641E7;
    address internal constant ADAPTER_PONS_VENUE = 0x1728A467904525084b0759793DAA34ccf7793D20;

    bool internal forked;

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
    }

    /// The live router and the core it depends on are configured as the deployment record and config say, and no
    /// pending governance action is waiting that this round would need to flag.
    function test_RT6_liveRouterAndCoreConfig() public onlyFork {
        // router immutables
        assertEq(SR.FEE_SINK(), address(SINK));
        assertEq(SR.FEE_PRODUCT(), SINK.PRODUCT_ID());
        assertEq(SR.PRODUCT_ID(), bytes32(0));
        assertEq(SR.WETH(), WETH);
        assertEq(address(SR.collector()), address(COLLECTOR));
        assertEq(address(SR.feeConfig()), address(FEE_CONFIG));
        assertEq(SR.VENUE_DELAY(), 2 days);
        assertEq(SR.PONS_V2_VENUE(), ROUTER_PONS_VENUE);
        assertTrue(SR.isStableAsset(USDG));
        assertFalse(SR.isStableAsset(WETH));
        // venues: exactly the deployed list, no pending proposal on any of them, the adapter's Pons venue not usable
        address[6] memory v = [SWAP_ROUTER02, POOL_MANAGER, ROUTER_PONS_VENUE, PONS_V3_HOOK, PONS_V2_HOOK, V2_FACTORY];
        uint8[6] memory k = [0, 1, 2, 3, 3, 4];
        for (uint256 i = 0; i < 6; ++i) {
            assertTrue(SR.isVenue(v[i], k[i]), "venue enabled with its kind");
            assertEq(SR.venueEta(v[i]), 0, "no pending re-proposal");
        }
        assertFalse(SR.venueEnabled(ADAPTER_PONS_VENUE));
        assertEq(SR.venueKindPlusOne(ADAPTER_PONS_VENUE), 0, "not proposed");
        // roles: founder multisig is admin; the deployer kept nothing
        assertTrue(SR.hasRole(SR.DEFAULT_ADMIN_ROLE(), FOUNDER));
        assertFalse(SR.hasRole(SR.DEFAULT_ADMIN_ROLE(), DEPLOYER));
        assertFalse(SR.hasRole(SR.VENUE_MANAGER_ROLE(), DEPLOYER));
        assertFalse(SR.hasRole(SR.VENUE_GUARDIAN_ROLE(), DEPLOYER));
        // fee path: sink is the active adapter of its product, intake open, router bound
        FeeCollector.Product memory p = COLLECTOR.getProduct(SINK.PRODUCT_ID());
        assertTrue(p.active);
        assertEq(p.adapter, address(SINK));
        assertFalse(COLLECTOR.paused());
        assertTrue(COLLECTOR.router() != address(0));
        // fee config: rates, timelock, nothing queued (RT6-F-01 is latent only)
        assertEq(FEE_CONFIG.feeBps(keccak256("SWAP_STANDARD")), 30);
        assertEq(FEE_CONFIG.feeBps(keccak256("SWAP_STABLE")), 10);
        assertEq(FEE_CONFIG.timelock(), 48 hours);
        assertEq(FEE_CONFIG.pendingTimelockEta(), 0, "no queued timelock decrease");
        (, uint64 eta) = FEE_CONFIG.pendingFee(keccak256("SWAP_STANDARD"));
        assertEq(eta, 0);
        // RT6-G-01: the fee owner and the emergency guardian are the same key
        assertEq(FEE_CONFIG.owner(), FOUNDER);
        assertEq(FEE_CONFIG.guardian(), FOUNDER);
        // RT3-L-01 still open: no buyback executor, so settlement reverts ExecutorNotBound
        assertEq(RESERVE.executor(), address(0));
        // router holds nothing
        assertEq(IWethLive(WETH).balanceOf(address(SR)), 0);
        assertEq(IWethLive(USDG).balanceOf(address(SR)), 0);
    }

    /// RT6-R-01 on the live router: a recipient that unwraps its own WETH while being paid inflates the measured
    /// ETH delivery (return value, DeliveredAsEth, UniversalSwapExecuted.amountOut) by exactly that amount.
    function test_RT6R01_live_inflatedEthDelivery() public onlyFork {
        address user = makeAddr("rt6-live-user");
        vm.deal(user, 10 ether);
        RT6LiveInflatingRecipient rcp = new RT6LiveInflatingRecipient{value: 1 ether}(address(SR), IWethLive(WETH));
        vm.startPrank(user);
        IWethLive(WETH).deposit{value: 1 ether}();
        IWethLive(WETH).approve(address(SR), type(uint256).max);
        IWethLive(USDG).approve(address(SR), type(uint256).max);
        // 1) buy some USDG
        U.UniversalSwapQuote memory b = _q(user, WETH, USDG, 0.05 ether, 1);
        (uint256 usdgOut,) = SR.swap(b, "");
        // 2) sell it back as ETH to the inflating recipient
        U.UniversalSwapQuote memory q = _q(user, USDG, WETH, usdgOut, 2);
        q.recipient = address(rcp);
        // reference: the same quote delivered as WETH (state reverted afterwards)
        uint256 snap = vm.snapshotState();
        (uint256 realOut,) = SR.swap(q, "");
        vm.revertToState(snap);
        uint256 e0 = address(rcp).balance;
        uint256 w0 = IWethLive(WETH).balanceOf(address(rcp));
        (uint256 out,) = SR.swapToEth(q);
        vm.stopPrank();
        assertGt(realOut, 0);
        assertEq(w0 - IWethLive(WETH).balanceOf(address(rcp)), 0.01 ether, "recipient unwrapped its own WETH");
        assertEq(out, realOut + 0.01 ether, "reported delivery = real payout + recipient's own unwrap");
        assertEq(address(rcp).balance - e0, out);
        assertEq(IWethLive(WETH).balanceOf(address(SR)), 0);
        assertEq(address(SR).balance, 0);
    }

    function _q(address who, address tIn, address tOut, uint256 amt, uint256 nonce)
        internal
        view
        returns (U.UniversalSwapQuote memory q)
    {
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = U.Leg({kind: 0, venue: SWAP_ROUTER02, tokenIn: tIn, tokenOut: tOut, data: abi.encodePacked(tIn, uint24(500), tOut)});
        q.user = who;
        q.tokenIn = tIn;
        q.tokenOut = tOut;
        q.amountIn = amt;
        q.legs = legs;
        (, q.feeToken) = SR.feeSideFor(tIn, address(0), tOut);
        q.feeBps = SR.currentFeeBps(tIn, tOut);
        q.minAmountOut = 1;
        q.recipient = who;
        q.nonce = uint256(keccak256("rt6")) + nonce;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }
}
