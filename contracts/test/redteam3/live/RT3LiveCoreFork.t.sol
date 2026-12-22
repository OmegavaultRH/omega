// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../../src/economics/BuybackReserve.sol";
import {RewardDistributor} from "../../../src/economics/RewardDistributor.sol";
import {TeamTreasuryLedger} from "../../../src/economics/TeamTreasuryLedger.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";
import {OmegaTransferFeeRouter} from "../../../src/fees/OmegaTransferFeeRouter.sol";
import {OmegaUniversalSwapAdapter} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {OmegaVaultFactory} from "../../../src/vault/OmegaVaultFactory.sol";
import {OmegaVault} from "../../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../../src/vault/OmegaVaultTypes.sol";
import {IPQVerifier} from "../../../src/vault/IPQVerifier.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../../src/mocks/FeeOnTransferERC20.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IERC20RT3 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

interface IWETHRT3 {
    function deposit() external payable;
}

interface IUSDGFacetsRT3 {
    function getFacet(bytes4) external view returns (address);
}

/// @dev Sends its whole balance to `to` with SELFDESTRUCT in its constructor (still a transfer under EIP-6780).
contract ForceFeedRT3 {
    constructor(address payable to) payable {
        selfdestruct(to);
    }
}

/// @title Red team round 3, track B: the LIVE core contracts on Robinhood Chain (4663), attacked on a fork.
/// @notice Opt-in: OMEGA_FORK=1 OMEGA_FORK_RPC=http://127.0.0.1:<anvil fork of 4663> forge test --match-path
///         'test/redteam3/live/*'. Without OMEGA_FORK every test is skipped (the default offline suite stays green).
///         Nothing here is ever sent to the real network; synthetic accounts only. "Founder" actions are pranks of the
///         real role holder on the fork, to show what the founder can and cannot do.
contract RT3LiveCoreForkTest is Test {
    // ---- live addresses (contracts/deployments/4663/omega.json)
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    AssetRegistry internal constant REGISTRY = AssetRegistry(0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294);
    RevenueRouter internal constant ROUTER = RevenueRouter(payable(0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2));
    BuybackReserve internal constant RESERVE = BuybackReserve(0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB);
    RewardDistributor internal constant REWARDS = RewardDistributor(0x34205fC63e418e7a1C1E0561a3b048678e07bCBB);
    TeamTreasuryLedger internal constant TEAM = TeamTreasuryLedger(0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2);
    OmegaFeeSink internal constant PRIVACY_SINK = OmegaFeeSink(payable(0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a));
    OmegaFeeSink internal constant BRIDGE_SINK = OmegaFeeSink(payable(0x187fd516686b65EdE81816F37dbA2091F4df2052));
    OmegaFeeSink internal constant PAYMENTS_SINK = OmegaFeeSink(payable(0xb5f35AA91708c4F545b3510ADAeb8b334f443A69));
    OmegaFeeConfig internal constant FEE_CONFIG = OmegaFeeConfig(0x63380b032F05Cfe174beb0e70C843870C8F67aD2);
    OmegaTransferFeeRouter internal constant TRANSFER_ROUTER =
        OmegaTransferFeeRouter(payable(0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b));
    OmegaUniversalSwapAdapter internal constant UNI =
        OmegaUniversalSwapAdapter(payable(0xdD17F1512e0613557eC0df630fC0ecFc8C747250));
    OmegaSwapFeeAdapter internal constant SFA = OmegaSwapFeeAdapter(0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076);
    OmegaVaultFactory internal constant FACTORY = OmegaVaultFactory(0x7F9886a33174c28678Ada1AAc27CB648c80aa331);
    address internal constant MLDSA = 0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant PONS_V2_VENUE = 0x1728A467904525084b0759793DAA34ccf7793D20;

    bool internal forked;
    address internal attacker = makeAddr("rt3-attacker");
    address internal user = makeAddr("rt3-user");
    address internal keeper = makeAddr("rt3-keeper");

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663, "not a fork of 4663");
        require(address(COLLECTOR).code.length != 0, "live core not found");
        forked = true;
        vm.deal(attacker, 100 ether);
        vm.deal(user, 100 ether);
        vm.deal(keeper, 1 ether);
    }

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    // ================================================================== helpers

    /// @dev A third party pays ETH into a sink (any fee wrapper does the same) and flushes it: one real receipt.
    function _ethReceipt(OmegaFeeSink sink, uint256 amount) internal returns (bytes32 key) {
        vm.prank(attacker);
        (bool ok,) = address(sink).call{value: amount}("");
        require(ok, "sink refused ETH");
        vm.prank(keeper);
        key = sink.flush(address(0));
    }

    function _one(bytes32 k) internal pure returns (bytes32[] memory a) {
        a = new bytes32[](1);
        a[0] = k;
    }

    /// @dev Founder binds a stand-in executor ON THE FORK ONLY, so settlement can be exercised. On mainnet the binding
    ///      is one-shot and must be the real BuybackExecutor (RT-03).
    function _bindStandInExecutor() internal returns (address ex) {
        ex = makeAddr("rt3-standin-executor");
        if (RESERVE.executor() == address(0)) {
            vm.prank(FOUNDER);
            RESERVE.bindExecutor(ex);
        } else {
            ex = RESERVE.executor();
        }
    }

    // ================================================================== RT3-L-00: live wiring snapshot

    /// Read-only: the wiring the rest of this file relies on, read from the fork of the live chain.
    function test_fork_RT3L00_liveWiringSnapshot() public onlyFork {
        assertEq(COLLECTOR.router(), address(ROUTER), "collector router");
        assertEq(address(COLLECTOR.registry()), address(REGISTRY), "collector registry");
        assertEq(address(ROUTER.collector()), address(COLLECTOR));
        assertEq(address(ROUTER.buybackReserve()), address(RESERVE));
        assertEq(address(ROUTER.rewardDistributor()), address(REWARDS));
        assertEq(address(ROUTER.teamTreasury()), address(TEAM));
        assertEq(ROUTER.SETTLEMENT_DELAY(), 3600);
        assertEq(RESERVE.router(), address(ROUTER));
        assertEq(REWARDS.router(), address(ROUTER));
        assertEq(TEAM.router(), address(ROUTER));
        assertEq(FEE_CONFIG.feeRecipient(), address(BRIDGE_SINK), "immutable feeRecipient = bridge sink (Relay fees unclaimable, known)");
        assertEq(FEE_CONFIG.owner(), FOUNDER);
        assertEq(FEE_CONFIG.guardian(), FOUNDER);
        OmegaFeeSink[3] memory sinks = [PRIVACY_SINK, BRIDGE_SINK, PAYMENTS_SINK];
        for (uint256 i = 0; i < 3; i++) {
            FeeCollector.Product memory p = COLLECTOR.getProduct(sinks[i].PRODUCT_ID());
            assertEq(p.adapter, address(sinks[i]), "sink is its product's adapter");
            assertTrue(p.active, "sink product active");
            assertEq(address(sinks[i].COLLECTOR()), address(COLLECTOR));
        }
        assertEq(COLLECTOR.getProduct(UNI.PRODUCT_ID()).adapter, address(UNI));
        assertEq(COLLECTOR.getProduct(SFA.PRODUCT_ID()).adapter, address(SFA));
        assertTrue(REGISTRY.isFeeAsset(NATIVE) && REGISTRY.isFeeAsset(WETH) && REGISTRY.isFeeAsset(USDG));
        // every admin role with the founder EOA, none with the deployer
        address deployer = 0x9E698A48C9A6009559E235271683990D40F4aB75;
        address[8] memory rc = [
            address(COLLECTOR), address(REGISTRY), address(RESERVE), address(REWARDS), address(TEAM), address(UNI),
            address(SFA), 0xe346E6D9726bc4F147a5AED06dF601b44b1688D4
        ];
        for (uint256 i = 0; i < rc.length; i++) {
            (bool ok, bytes memory r) = rc[i].staticcall(abi.encodeWithSignature("hasRole(bytes32,address)", bytes32(0), FOUNDER));
            assertTrue(ok && abi.decode(r, (bool)), "founder is admin");
            (ok, r) = rc[i].staticcall(abi.encodeWithSignature("hasRole(bytes32,address)", bytes32(0), deployer));
            assertTrue(ok && !abi.decode(r, (bool)), "deployer holds no admin role");
        }
        console2.log("block", block.number, "timestamp", block.timestamp);
        console2.log("founder ETH balance on 4663 (needs gas to react: cancel/disable/pause)", FOUNDER.balance);
        console2.log("executor", RESERVE.executor());
        console2.log("receipts", COLLECTOR.receiptCount());
    }

    // ================================================================== RT3-L-01: fees cannot leave the collector

    /// RT3-L-01. No deployed product adapter (3 OmegaFeeSinks, OmegaSwapFeeAdapter, OmegaUniversalSwapAdapter) has any
    /// code path that calls FeeCollector.refund, and a re-pointed product can never refund old receipts (RT-01 fix).
    /// The only exit for a receipt is RevenueRouter.settle, which reverts until BuybackReserve.bindExecutor. So until
    /// the buyback executor exists, 100 % of fees (including the 50 % rewards and 10 % team share) are frozen.
    function test_fork_RT3L01_feesFrozenUntilExecutorBound_noRefundPath() public onlyFork {
        if (RESERVE.executor() != address(0)) return; // state moved on: executor already bound
        bytes32 key = _ethReceipt(PAYMENTS_SINK, 1 ether);
        vm.warp(block.timestamp + 3601);

        // settlement: blocked by the reserve
        vm.prank(keeper);
        vm.expectRevert(BuybackReserve.ExecutorNotBound.selector);
        ROUTER.settle(NATIVE, _one(key));

        // refund: nobody can, not the founder, not a stranger
        bytes32 pid = PAYMENTS_SINK.PRODUCT_ID();
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, pid, attacker));
        COLLECTOR.refund(key, attacker);
        vm.prank(FOUNDER);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, pid, FOUNDER));
        COLLECTOR.refund(key, FOUNDER);
        // the founder re-points the product to an address it controls: still no refund (RT-01 binding)
        address newAdapter = makeAddr("rt3-new-adapter");
        vm.prank(FOUNDER);
        COLLECTOR.registerProduct(pid, newAdapter, bytes32(0));
        vm.prank(newAdapter);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, pid, newAdapter));
        COLLECTOR.refund(key, newAdapter);
        // ... and the sink, which deposited it, has no refund function at all (only flush + receivePoolFees)
        (bool ok,) = address(PAYMENTS_SINK).call(abi.encodeWithSignature("refund(bytes32,address)", key, attacker));
        assertFalse(ok, "sink has no refund entry point");

        // the receipt is still Received and backed
        assertEq(uint8(COLLECTOR.getReceipt(key).status), uint8(FeeCollector.ReceiptStatus.Received));
        assertEq(address(COLLECTOR).balance, 1 ether);

        // the ONLY unlock: the founder binds the executor (one-shot, irreversible). Shown with a stand-in on the fork.
        address ex = _bindStandInExecutor();
        vm.prank(keeper);
        ROUTER.settle(NATIVE, _one(key));
        assertEq(RESERVE.accounted(NATIVE), 0.4 ether);
        assertEq(REWARDS.accounted(NATIVE), 0.5 ether);
        assertEq(TEAM.accounted(NATIVE), 0.1 ether);
        // whoever is bound as executor can take the whole 40 % bucket: the binding must be the real BuybackExecutor
        vm.prank(ex);
        RESERVE.release(NATIVE, 0.4 ether);
        assertEq(ex.balance, 0.4 ether);
    }

    /// RT3-L-01b (Info). "Settle reverts until the executor is bound" is not absolute: while the asset's cumulative
    /// settled total is <= 2 base units the buyback increment is 0 and the reserve is never called, so a stranger can
    /// settle 1-2 wei receipts today. Harmless (1 wei reaches the reward bucket), but monitoring that alerts on
    /// "SettlementExecuted before the executor exists" should expect it.
    function test_fork_RT3L01b_dustSettlesBeforeExecutorBound() public onlyFork {
        if (RESERVE.executor() != address(0) || ROUTER.ledger(NATIVE).cumulativeSettled != 0) return;
        bytes32 k = _ethReceipt(PRIVACY_SINK, 2);
        vm.warp(block.timestamp + 3601);
        vm.prank(attacker);
        ROUTER.settle(NATIVE, _one(k));
        assertEq(REWARDS.accounted(NATIVE), 1, "1 wei reached the rewards bucket");
        assertEq(ROUTER.dust(NATIVE), 1);
        bytes32 k2 = _ethReceipt(PRIVACY_SINK, 1 ether);
        vm.warp(block.timestamp + 3601);
        vm.expectRevert(BuybackReserve.ExecutorNotBound.selector);
        ROUTER.settle(NATIVE, _one(k2));
    }

    // ================================================================== RT3-L-02: fees in unlisted assets

    /// RT3-L-02. OmegaTransferFeeRouter (and the canonical-withdraw wrapper for bridged tokens) accept ANY ERC-20, and
    /// STEALTH_SEND charges 10 bps. The fee lands in the payments sink, but flush reverts UnsupportedAsset because
    /// only ETH, WETH and USDG are listed. Standard tokens wait until the founder lists them. A fee-on-transfer token
    /// can never leave: listing as FeeOnTransfer is refused, and listed as "standard" the collector rejects the short
    /// transfer. Those fees are stuck forever in an ownerless sink.
    function test_fork_RT3L02_unlistedAndFeeOnTransferFeesStuckInSink() public onlyFork {
        // (a) a plain ERC-20 nobody listed
        MockERC20 x = new MockERC20("Other token", "OTHER", 18);
        x.mint(user, 1000 ether);
        vm.startPrank(user);
        x.approve(address(TRANSFER_ROUTER), 1000 ether);
        TRANSFER_ROUTER.sendStealth(
            address(x), 1000 ether, makeAddr("stealth"), abi.encodePacked(bytes1(0x02), bytes32(uint256(7))), 1, false, 10, uint64(block.timestamp)
        );
        vm.stopPrank();
        assertEq(x.balanceOf(address(PAYMENTS_SINK)), 1 ether, "10 bps fee in the sink");
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.UnsupportedAsset.selector, address(x)));
        PAYMENTS_SINK.flush(address(x));
        // the founder can release it by listing the asset
        vm.prank(FOUNDER);
        REGISTRY.listAsset(address(x), AssetRegistry.TokenClass.StandardERC20, 1);
        vm.prank(keeper);
        PAYMENTS_SINK.flush(address(x));
        assertEq(x.balanceOf(address(COLLECTOR)), 1 ether);

        // (b) a fee-on-transfer token: stuck forever
        FeeOnTransferERC20 f = new FeeOnTransferERC20(100); // 1 % transfer tax
        f.mint(user, 1000 ether);
        vm.startPrank(user);
        f.approve(address(TRANSFER_ROUTER), 1000 ether);
        TRANSFER_ROUTER.sendStealth(
            address(f), 1000 ether, makeAddr("stealth2"), abi.encodePacked(bytes1(0x03), bytes32(uint256(9))), 1, false, 10, uint64(block.timestamp)
        );
        vm.stopPrank();
        uint256 stuck = f.balanceOf(address(PAYMENTS_SINK));
        assertGt(stuck, 0, "fee arrived (taxed)");
        vm.prank(FOUNDER);
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.UnsupportedTokenClass.selector, address(f), AssetRegistry.TokenClass.FeeOnTransfer));
        REGISTRY.listAsset(address(f), AssetRegistry.TokenClass.FeeOnTransfer, 1);
        vm.prank(FOUNDER);
        REGISTRY.listAsset(address(f), AssetRegistry.TokenClass.StandardERC20, 1); // a false declaration does not help
        vm.prank(keeper);
        vm.expectRevert(); // TransferAmountMismatch inside collect
        PAYMENTS_SINK.flush(address(f));
        assertEq(f.balanceOf(address(PAYMENTS_SINK)), stuck, "fee-on-transfer fee stuck in the ownerless sink");
    }

    // ================================================================== RT3-L-03: venue / router / destination timelock edges

    /// RT3-L-03. enableVenue at eta-1 reverts; at EXACTLY eta any stranger enables. After that the founder's
    /// cancelVenueProposal reverts (VenueNotProposed): a founder who planned to cancel at the deadline loses the race
    /// to any mempool watcher, and must use disableVenue (immediate, works), not cancel. After disable, nobody can
    /// re-enable without a new proposal and a new 2-day wait.
    function test_fork_RT3L03_enableVenueAtEta_raceAndRecovery() public onlyFork {
        if (UNI.venueEnabled(SWAP_ROUTER02)) return;
        uint64 eta = UNI.venueEta(SWAP_ROUTER02);
        assertGt(eta, 0, "venue proposed");
        // wrong args
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(OmegaUniversalSwapAdapter.VenueNotProposed.selector, address(0xbeef)));
        UNI.enableVenue(address(0xbeef));
        // one second early
        vm.warp(eta - 1);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(OmegaUniversalSwapAdapter.VenueTimelocked.selector, SWAP_ROUTER02, eta));
        UNI.enableVenue(SWAP_ROUTER02);
        // stranger cannot cancel or disable
        vm.prank(attacker);
        vm.expectRevert();
        UNI.cancelVenueProposal(SWAP_ROUTER02);
        vm.prank(attacker);
        vm.expectRevert();
        UNI.disableVenue(SWAP_ROUTER02);

        uint256 snap = vm.snapshotState();
        // exactly at eta the stranger wins the race
        vm.warp(eta);
        vm.prank(attacker);
        UNI.enableVenue(SWAP_ROUTER02);
        assertTrue(UNI.isVenue(SWAP_ROUTER02, UNI.KIND_V3()));
        vm.prank(FOUNDER);
        vm.expectRevert(abi.encodeWithSelector(OmegaUniversalSwapAdapter.VenueNotProposed.selector, SWAP_ROUTER02));
        UNI.cancelVenueProposal(SWAP_ROUTER02);
        // the right tool works immediately and is final
        vm.prank(FOUNDER);
        UNI.disableVenue(SWAP_ROUTER02);
        assertFalse(UNI.venueEnabled(SWAP_ROUTER02));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(OmegaUniversalSwapAdapter.VenueNotProposed.selector, SWAP_ROUTER02));
        UNI.enableVenue(SWAP_ROUTER02);
        // double enable is impossible too
        vm.revertToState(snap);
        vm.warp(eta + 1 days);
        vm.prank(attacker);
        UNI.enableVenue(SWAP_ROUTER02);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(OmegaUniversalSwapAdapter.VenueNotProposed.selector, SWAP_ROUTER02));
        UNI.enableVenue(SWAP_ROUTER02);

        // founder cancels BEFORE eta: nobody can enable afterwards
        vm.revertToState(snap);
        vm.prank(FOUNDER);
        UNI.cancelVenueProposal(SWAP_ROUTER02);
        vm.warp(eta + 1);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(OmegaUniversalSwapAdapter.VenueNotProposed.selector, SWAP_ROUTER02));
        UNI.enableVenue(SWAP_ROUTER02);
    }

    /// RT3-L-03 (all six venues). Enabling them in any order, by anyone, right at their etas leaves each with exactly
    /// its proposed kind; no ordering creates a venue of another kind (the kind cannot be changed by enableVenue).
    function test_fork_RT3L03b_allSixVenuesAnyOrderKeepTheirKind() public onlyFork {
        address[6] memory v = [
            SWAP_ROUTER02, POOL_MANAGER, 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f, 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc,
            0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044, PONS_V2_VENUE
        ];
        uint8[6] memory kinds = [0, 1, 4, 3, 3, 2];
        uint64 last;
        for (uint256 i = 0; i < 6; i++) {
            if (UNI.venueEnabled(v[i])) return; // already done on the live chain
            assertEq(UNI.venueKindPlusOne(v[i]), kinds[i] + 1, "proposed kind");
            if (UNI.venueEta(v[i]) > last) last = UNI.venueEta(v[i]);
        }
        vm.warp(last);
        for (uint256 j = 6; j > 0; j--) {
            vm.prank(attacker);
            UNI.enableVenue(v[j - 1]);
        }
        for (uint256 i = 0; i < 6; i++) {
            assertTrue(UNI.isVenue(v[i], kinds[i]), "kind kept");
            for (uint8 k = 0; k < 5; k++) if (k != kinds[i]) assertFalse(UNI.isVenue(v[i], k));
        }
    }

    /// RT3-L-03c. Same timelock shape on the legacy OmegaSwapFeeAdapter (shielded swaps depend on it).
    function test_fork_RT3L03c_enableRouterAtEta() public onlyFork {
        if (SFA.routerEnabled(SWAP_ROUTER02)) return;
        uint64 eta = SFA.routerEta(SWAP_ROUTER02);
        vm.warp(eta - 1);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterTimelocked.selector, SWAP_ROUTER02, eta));
        SFA.enableRouter(SWAP_ROUTER02);
        vm.warp(eta);
        vm.prank(attacker);
        SFA.enableRouter(SWAP_ROUTER02);
        assertTrue(SFA.routerEnabled(SWAP_ROUTER02));
        vm.prank(FOUNDER);
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterNotProposed.selector, SWAP_ROUTER02));
        SFA.cancelRouterProposal(SWAP_ROUTER02);
        vm.prank(FOUNDER);
        SFA.disableRouter(SWAP_ROUTER02);
        assertFalse(SFA.routerEnabled(SWAP_ROUTER02));
    }

    /// RT3-L-03d. TeamTreasuryLedger: activateDestination at eta-1 reverts, at eta anyone activates the founder EOA;
    /// a later cancel reverts (NoPendingDestination). Changing it again is a new 7-day proposal. A stranger cannot
    /// propose or withdraw.
    function test_fork_RT3L03d_activateDestinationEdges() public onlyFork {
        if (TEAM.pendingDestination() == address(0)) return;
        uint64 eta = TEAM.pendingEta();
        assertEq(TEAM.pendingDestination(), FOUNDER);
        vm.warp(eta - 1);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(TeamTreasuryLedger.TimelockNotElapsed.selector, eta));
        TEAM.activateDestination();
        vm.prank(attacker);
        vm.expectRevert();
        TEAM.proposeDestination(attacker, bytes32(0));
        vm.warp(eta);
        vm.prank(attacker);
        TEAM.activateDestination();
        assertEq(TEAM.destination(), FOUNDER);
        vm.prank(FOUNDER);
        vm.expectRevert(TeamTreasuryLedger.NoPendingDestination.selector);
        TEAM.cancelDestination();
        vm.prank(attacker);
        vm.expectRevert();
        TEAM.withdraw(NATIVE, 1);
    }

    // ================================================================== RT3-L-04: settlement griefing

    /// RT3-L-04 (Low, liveness). Once settlement runs, a stranger can front-run a keeper's batch by settling ONE of its
    /// keys; the keeper's whole batch reverts (ReceiptNotReceived) and must be rebuilt. Nothing is lost; the keeper
    /// should pre-filter keys with getReceipt(...).status == Received in the same block, or settle small batches.
    function test_fork_RT3L04_frontRunSettleOneKeyRevertsKeeperBatch() public onlyFork {
        _bindStandInExecutor();
        bytes32[] memory keys = new bytes32[](3);
        keys[0] = _ethReceipt(BRIDGE_SINK, 1 ether);
        keys[1] = _ethReceipt(BRIDGE_SINK, 2 ether);
        keys[2] = _ethReceipt(BRIDGE_SINK, 3 ether);
        vm.warp(block.timestamp + 3601);
        vm.prank(attacker);
        ROUTER.settle(NATIVE, _one(keys[1]));
        vm.prank(keeper);
        vm.expectRevert(
            abi.encodeWithSelector(FeeCollector.ReceiptNotReceived.selector, keys[1], FeeCollector.ReceiptStatus.Settled)
        );
        ROUTER.settle(NATIVE, keys);
        bytes32[] memory rest = new bytes32[](2);
        (rest[0], rest[1]) = (keys[0], keys[2]);
        vm.prank(keeper);
        ROUTER.settle(NATIVE, rest);
        assertEq(COLLECTOR.totals(NATIVE).pending, 0);
    }

    /// RT3-L-04b (Info). Receipt spam: anyone can donate 1 wei to a sink and flush it, creating a receipt. The attacker
    /// pays more gas per receipt than a keeper pays to settle it, and a keeper may simply skip dust receipts (settle is
    /// per key; nothing iterates over all receipts). No unbounded loop exists once the executor is bound.
    function test_fork_RT3L04b_receiptSpamCostsAttackerMoreThanKeeper() public onlyFork {
        _bindStandInExecutor();
        uint256 n = 40;
        bytes32[] memory keys = new bytes32[](n);
        uint256 g0 = gasleft();
        for (uint256 i = 0; i < n; i++) {
            (bool ok,) = address(PRIVACY_SINK).call{value: 1}("");
            require(ok);
            keys[i] = PRIVACY_SINK.flush(address(0));
        }
        uint256 attackerGas = g0 - gasleft();
        vm.warp(block.timestamp + 3601);
        g0 = gasleft();
        ROUTER.settle(NATIVE, keys);
        uint256 keeperGas = g0 - gasleft();
        console2.log("attacker gas per dust receipt", attackerGas / n);
        console2.log("keeper gas per settled key (batch of 40)", keeperGas / n);
        assertGt(attackerGas, keeperGas, "spam costs more than cleaning it up");
    }

    // ================================================================== RT3-L-05: collector / router / sink griefing

    /// RT3-L-05 (refuted). A stranger cannot collect under any product, send plain ETH to the collector or the router,
    /// or flush an empty sink. Force-fed ETH (SELFDESTRUCT) and donated WETH make the collector over-backed only; the
    /// router measures what it receives per call, so exact settlement still works and the donations stay unaccounted.
    function test_fork_RT3L05_collectorRouterSinkGriefingRefuted() public onlyFork {
        bytes32 pid = PRIVACY_SINK.PRODUCT_ID();
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, pid, attacker));
        COLLECTOR.collect{value: 1}(pid, bytes32(uint256(1)), NATIVE, 1);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.NotProductAdapter.selector, keccak256("FAKE"), attacker));
        COLLECTOR.collect(keccak256("FAKE"), bytes32(uint256(1)), WETH, 1);
        vm.prank(attacker);
        (bool ok,) = address(COLLECTOR).call{value: 1}("");
        assertFalse(ok, "collector refuses plain ETH");
        vm.prank(attacker);
        (ok,) = address(ROUTER).call{value: 1}("");
        assertFalse(ok, "router refuses plain ETH");
        vm.prank(attacker);
        vm.expectRevert(OmegaFeeSink.NothingToFlush.selector);
        BRIDGE_SINK.flush(WETH);
        // stranger cannot pause or register
        vm.prank(attacker);
        vm.expectRevert();
        COLLECTOR.pause();
        vm.prank(attacker);
        vm.expectRevert();
        COLLECTOR.registerProduct(pid, attacker, bytes32(0));

        // donations
        _bindStandInExecutor();
        bytes32 k = _ethReceipt(PAYMENTS_SINK, 1 ether);
        vm.prank(attacker);
        new ForceFeedRT3{value: 5 ether}(payable(address(COLLECTOR)));
        vm.prank(attacker);
        new ForceFeedRT3{value: 1 ether}(payable(address(ROUTER)));
        vm.startPrank(attacker);
        IWETHRT3(WETH).deposit{value: 1 ether}();
        IERC20RT3(WETH).transfer(address(ROUTER), 1 ether);
        vm.stopPrank();
        vm.warp(block.timestamp + 3601);
        uint256 dust0 = ROUTER.dust(NATIVE);
        vm.prank(keeper);
        ROUTER.settle(NATIVE, _one(k));
        assertEq(COLLECTOR.totals(NATIVE).settled, 1 ether, "donations not counted as fees");
        assertEq(ROUTER.dust(NATIVE), dust0, "router dust unchanged by donations");
        assertGe(address(COLLECTOR).balance, 5 ether, "force-fed ETH stays, unaccounted");
    }

    /// RT3-L-05b (refuted). Fee-sink edge cases: address(0) and the NATIVE sentinel both flush ETH; a flush while the
    /// collector is paused reverts and leaves the fee in the sink; after unpause it flushes. receivePoolFees with a
    /// native mismatch is refused.
    function test_fork_RT3L05b_sinkPausedAndNativeAliases() public onlyFork {
        vm.prank(attacker);
        (bool ok,) = address(PRIVACY_SINK).call{value: 1 ether}("");
        assertTrue(ok);
        vm.prank(FOUNDER);
        COLLECTOR.pause();
        vm.expectRevert(FeeCollector.IntakeIsPaused.selector);
        PRIVACY_SINK.flush(NATIVE);
        assertEq(address(PRIVACY_SINK).balance, 1 ether);
        vm.prank(FOUNDER);
        COLLECTOR.unpause();
        PRIVACY_SINK.flush(NATIVE);
        assertEq(address(PRIVACY_SINK).balance, 0);
        vm.prank(attacker);
        vm.expectRevert(OmegaFeeSink.NativeMismatch.selector);
        PRIVACY_SINK.receivePoolFees{value: 1}(address(0), 2);
    }

    // ================================================================== RT3-L-06: vault factory front-run

    /// RT3-L-06 (Info, UX). A mempool watcher can copy a pending createVault and land it first. The front-runner deploys
    /// the IDENTICAL vault (same address, same device and recovery key hashes, same delay): possession proofs are bound
    /// to the predicted address and the address binds the whole config. The victim's transaction reverts. The app must
    /// treat "createVault reverted but factory.isVault(predicted)" as success. (The ML-DSA verifier is mocked to accept
    /// on the fork, because real possession proofs need the user's keys; the address binding does not depend on it.)
    function test_fork_RT3L06_createVaultFrontRunDeploysIdenticalVault() public onlyFork {
        vm.mockCall(MLDSA, abi.encodeWithSelector(IPQVerifier.verify.selector), abi.encode(true));
        OmegaVaultFactory.CreateParams memory p;
        p.device = T.KeyProof(_pk("device"), new bytes(3309));
        p.recovery = T.KeyProof(_pk("recovery"), new bytes(3309));
        p.challengeHash = keccak256("challenge");
        p.recoveryDelay = 7 days;
        p.userSalt = keccak256("salt");
        address predicted = FACTORY.predictVault(keccak256(p.device.pubkey), keccak256(p.recovery.pubkey), 7 days, p.userSalt);
        // pre-funded predicted address (users can deposit before deployment): the front-runner gains nothing
        vm.deal(predicted, 1 ether);
        vm.prank(attacker);
        address v = FACTORY.createVault(p);
        assertEq(v, predicted);
        assertTrue(FACTORY.isVault(predicted));
        assertEq(OmegaVault(payable(v)).recoveryKeyHash(), keccak256(p.recovery.pubkey));
        assertTrue(OmegaVault(payable(v)).isDeviceActive(keccak256(p.device.pubkey)));
        assertEq(predicted.balance, 1 ether);
        vm.prank(user);
        vm.expectRevert();
        FACTORY.createVault(p);
        vm.clearMockedCalls();
    }

    function _pk(string memory seed) internal pure returns (bytes memory pk) {
        pk = new bytes(1952);
        for (uint256 i = 0; i < 1952; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            for (uint256 j = 0; j < 32 && i + j < 1952; j++) pk[i + j] = w[j];
        }
    }

    // ================================================================== RT3-L-07: USDG issuer controls

    /// RT3-L-07 (Info, external trust). The real USDG on 4663 is an upgradeable Paxos proxy whose facets include
    /// pause, freeze and wipeFrozenAddress. A freeze of the FeeCollector stops USDG settlement and refunds; a wipe makes
    /// FeeCollector's USDG balance fall below `pending`, so USDG settlement halts on BackingShortfall for good. Other
    /// assets settle independently (per-asset ledgers). No fee-on-transfer facet is installed today.
    function test_fork_RT3L07_usdgIssuerControlsPresent() public onlyFork {
        IUSDGFacetsRT3 u = IUSDGFacetsRT3(USDG);
        assertTrue(u.getFacet(bytes4(keccak256("pause()"))) != address(0), "pause facet");
        assertTrue(u.getFacet(bytes4(keccak256("freeze(address)"))) != address(0), "freeze facet");
        assertTrue(u.getFacet(bytes4(keccak256("wipeFrozenAddress(address)"))) != address(0), "wipe facet");
        assertEq(u.getFacet(bytes4(keccak256("feeRate()"))), address(0), "no transfer-fee facet today");
        // isolation: a USDG halt (simulated by a revert on every USDG transfer from the collector) does not block ETH.
        _bindStandInExecutor();
        bytes32 k = _ethReceipt(PAYMENTS_SINK, 1 ether);
        vm.mockCallRevert(USDG, abi.encodeWithSignature("transfer(address,uint256)"), "frozen");
        vm.warp(block.timestamp + 3601);
        ROUTER.settle(NATIVE, _one(k));
        vm.clearMockedCalls();
    }
}
