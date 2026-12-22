// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {PrivacyPoolRegistry} from "../../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {PoseidonBytecode} from "../../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../../src/privacy/generated/WithdrawVerifier.sol";
import {WithdrawPQVerifier} from "../../../src/privacy/generated/WithdrawPQVerifier.sol";
import {RagequitVerifier} from "../../../src/privacy/generated/RagequitVerifier.sol";
import {IPoolPQVerifier} from "../../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IWithdrawPQVerifier, IRagequitVerifier
} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {ShieldedBatchSwap} from "../../../src/privacy/actions/ShieldedBatchSwap.sol";
import {IShieldedPoolRegistry} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

interface IERC20P3 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @title Red team round 3, track B: the privacy ADD-ON wired against the LIVE core of 4663 (fork).
/// @notice Opt-in: OMEGA_FORK=1 OMEGA_FORK_RPC=http://127.0.0.1:<anvil fork of 4663> forge test --match-path
///         'test/redteam3/privacy/*'. Skipped without OMEGA_FORK. The registry is built with EXACTLY the constructor
///         arguments of OmegaPrivacyDeployBase._deployRegistry (core AssetRegistry, live OmegaFeeConfig, live privacy
///         OmegaFeeSink, live MLDSA65Verifier), except that the Groth16 verifiers are the bundled test ones: nothing here
///         needs a proof. Accounts: the core deployer and the founder are pranked on the fork; everyone else is synthetic.
contract RT3PrivacyWiringForkTest is Test {
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    address internal constant DEPLOYER = 0x9E698A48C9A6009559E235271683990D40F4aB75;
    address internal constant POSTMAN = 0x5Afe0000000000000000000000000000000A5b02; // synthetic operator
    AssetRegistry internal constant ASSETS = AssetRegistry(0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294);
    FeeCollector internal constant COLLECTOR = FeeCollector(payable(0x94A4c869f80da278305D91D6D46985E10A89CD82));
    OmegaFeeSink internal constant PRIVACY_SINK = OmegaFeeSink(payable(0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a));
    address internal constant FEE_CONFIG = 0x63380b032F05Cfe174beb0e70C843870C8F67aD2;
    address internal constant MLDSA = 0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E;
    OmegaSwapFeeAdapter internal constant SFA = OmegaSwapFeeAdapter(0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076);
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant ECON_NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    bool internal forked;
    PrivacyPoolRegistry internal reg;
    address internal attacker = makeAddr("rt3p-attacker");
    address internal user = makeAddr("rt3p-user");

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663 && address(COLLECTOR).code.length != 0, "not a fork of live 4663");
        forked = true;
        vm.deal(attacker, 10 ether);
        vm.deal(user, 10 ether);
        // steps 1-9 of the add-on plan, as the deployer
        vm.startPrank(DEPLOYER);
        address wv = address(new WithdrawVerifier());
        address wpq = address(new WithdrawPQVerifier());
        address rq = address(new RagequitVerifier());
        address h1 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1);
        address h2 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2);
        address h3 = PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3);
        reg = new PrivacyPoolRegistry(
            DEPLOYER,
            FOUNDER,
            ASSETS,
            IWithdrawVerifier(wv),
            IRagequitVerifier(rq),
            IPoseidon1(h1),
            IPoseidon2(h2),
            IPoseidon3(h3),
            IWithdrawPQVerifier(wpq),
            IPoolPQVerifier(MLDSA),
            FEE_CONFIG,
            address(PRIVACY_SINK)
        );
        reg.setAssetPolicy(address(0), true, 0, 1e15, 100 ether);
        reg.setAssetPolicy(USDG, true, 0, 1e6, 1e12);
        vm.stopPrank();
    }

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function _cfg(address asset, uint128 minDeposit) internal pure returns (PrivacyPoolRegistry.PoolConfig memory) {
        return PrivacyPoolRegistry.PoolConfig({
            asset: asset,
            vettingFeeBps: 0,
            feeSink: 0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a,
            aspPostman: POSTMAN,
            minDeposit: minDeposit
        });
    }

    // ================================================================== RT3-P-01: plan step squatting

    /// RT3-P-01 (Medium, launch availability; no funds at risk). The add-on plan creates its 4 pools in separate signed
    /// steps (10-13) AFTER setAssetPolicy (8-9). createPool is permissionless and every parameter (asset, postman,
    /// minimum, the live privacy sink) is public in the plan and on chain. A watcher who lands createPool with the
    /// official config between step 9 and step 10 makes the founder's step revert DuplicatePool. /admin/deploy then
    /// stops ("Step n failed on chain ... generate a new plan") and the attacker can repeat it on every new plan.
    /// The squatted pool is byte-identical (same CREATE2 address as planned, same immutables); only `creator` differs.
    function test_fork_RT3P01_poolCreationStepCanBeSquatted() public onlyFork {
        PrivacyPoolRegistry.PoolConfig memory c = _cfg(address(0), 1e15);
        address planned = reg.predictPoolAddress(PrivacyPoolRegistry.PoolKind.Classical, c);
        vm.prank(attacker);
        address squatted = reg.createPool(c);
        assertEq(squatted, planned, "same address the plan expects");
        vm.prank(DEPLOYER);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, squatted));
        reg.createPool(c);
        PrivacyPoolRegistry.PoolRecord memory r = reg.getPool(squatted);
        assertEq(r.creator, attacker, "only the creator field differs");
        assertEq(r.aspPostman, POSTMAN);
        assertEq(r.feeSink, address(PRIVACY_SINK));
        assertEq(r.generation, 1);
        assertEq(PrivacyPoolBase(payable(squatted)).ASP_POSTMAN(), POSTMAN);
        // same for the quantum pool of step 12
        PrivacyPoolRegistry.PoolConfig memory q = _cfg(USDG, 1e6);
        vm.prank(attacker);
        address qs = reg.createQuantumAuthPool(q);
        vm.prank(DEPLOYER);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, qs));
        reg.createQuantumAuthPool(q);
        // the founder's reverted step still consumed its nonce, so every later CREATE address in the plan is unchanged:
        // a deploy flow that accepts "DuplicatePool and latestPool(key) == planned and Active" as done would be immune.
        assertEq(reg.latestPool(reg.configKey(PrivacyPoolRegistry.PoolKind.Classical, c)), planned);
    }

    // ================================================================== RT3-P-02: registry admin window

    /// RT3-P-02 (Low). Step 18 is transferAdmin(founder): until the founder sends acceptAdmin, the DEPLOYER is still the
    /// registry admin and can still setGuardian / setAssetPolicy / transferAdmin again. Nobody else can accept or
    /// front-run acceptance. A guardian set in that window survives acceptAdmin, so the founder must also check
    /// `guardian()` (the guardian's supersede links steer clients to other pools). The founder EOA has 0 ETH on 4663
    /// today, so acceptAdmin cannot be sent until it is funded.
    function test_fork_RT3P02_adminWindowAndAccept() public onlyFork {
        vm.prank(DEPLOYER);
        reg.transferAdmin(FOUNDER);
        assertEq(reg.admin(), DEPLOYER, "deployer still admin until acceptAdmin");
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolRegistry.NotPendingAdmin.selector);
        reg.acceptAdmin();
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolRegistry.NotAdmin.selector);
        reg.transferAdmin(attacker);
        // what a leaked deployer key could still do in the window
        vm.prank(DEPLOYER);
        reg.setGuardian(attacker);
        vm.prank(FOUNDER);
        reg.acceptAdmin();
        assertEq(reg.admin(), FOUNDER);
        assertEq(reg.guardian(), attacker, "a guardian set in the window survives acceptAdmin");
        vm.prank(FOUNDER);
        reg.setGuardian(FOUNDER);
        vm.prank(DEPLOYER);
        vm.expectRevert(PrivacyPoolRegistry.NotAdmin.selector);
        reg.setGuardian(DEPLOYER);
        console2.log("founder ETH on 4663 (needs gas for acceptAdmin)", FOUNDER.balance);
    }

    // ================================================================== RT3-P-03 / P-04: ShieldedBatchSwap

    function _pools() internal returns (address ethPool, address usdgPool, address qUsdgPool) {
        vm.startPrank(DEPLOYER);
        ethPool = reg.createPool(_cfg(address(0), 1e15));
        usdgPool = reg.createPool(_cfg(USDG, 1e6));
        reg.createQuantumAuthPool(_cfg(address(0), 1e15));
        qUsdgPool = reg.createQuantumAuthPool(_cfg(USDG, 1e6));
        vm.stopPrank();
    }

    function _intent(ShieldedBatchSwap b, address outputPool, uint256 minOut) internal view returns (bytes memory) {
        return abi.encode(
            ShieldedBatchSwap.IntentData({
                epoch: b.currentEpoch(),
                router: SWAP_ROUTER02,
                poolFee: 500,
                outputPool: outputPool,
                minAmountOut: minOut,
                outputPrecommitment: 11,
                refundPrecommitment: 12,
                exitCommitment: keccak256(abi.encode(user, bytes32("salt")))
            })
        );
    }

    /// RT3-P-03 (Info, wiring). With the planned pool set (ETH, USDG, quantum ETH, quantum USDG) ShieldedBatchSwap can
    /// never take an intent: native-ETH pools are refused on both sides (WrongAsset) and the only ERC-20 pools are both
    /// USDG (tokenOut == tokenIn). The contract is deployed (step 17) but unusable until an ERC-20 pool of another asset
    /// (e.g. WETH) exists.
    function test_fork_RT3P03_batchSwapHasNoValidPairInPlannedPools() public onlyFork {
        (address ethPool, address usdgPool, address qUsdgPool) = _pools();
        ShieldedBatchSwap b = new ShieldedBatchSwap(IShieldedPoolRegistry(address(reg)), SFA, 600, 86400);
        vm.deal(address(b), 1 ether);
        bytes memory d1 = _intent(b, usdgPool, 1e6);
        bytes memory d2 = _intent(b, qUsdgPool, 1e6);
        bytes memory d3 = _intent(b, ethPool, 1e15);
        vm.prank(ethPool);
        vm.expectRevert(ShieldedBatchSwap.WrongAsset.selector);
        b.onShieldedWithdraw(address(0), 0.1 ether, d1); // native ETH source
        deal(USDG, address(b), 100e6);
        vm.prank(usdgPool);
        vm.expectRevert(ShieldedBatchSwap.WrongAsset.selector);
        b.onShieldedWithdraw(USDG, 10e6, d2); // USDG -> USDG
        vm.prank(usdgPool);
        vm.expectRevert(ShieldedBatchSwap.WrongAsset.selector);
        b.onShieldedWithdraw(USDG, 10e6, d3); // USDG -> native ETH
    }

    /// RT3-P-04 (Low). Batch intake does not check that the router is enabled in the core OmegaSwapFeeAdapter. Before
    /// enableRouter (or after a disableRouter) an intent is accepted, execute reverts (RouterNotEnabled), and the user's
    /// value is parked until refundExpired after REFUND_DELAY (24 h in the plan). Shown with a WETH pool the founder
    /// could add later. (ShieldedSwapAdapter fails the whole withdrawal instead, so the note stays unspent there.)
    function test_fork_RT3P04_batchIntakeAcceptsDisabledRouter_valueParked() public onlyFork {
        if (SFA.routerEnabled(SWAP_ROUTER02)) return; // state moved on (router enabled on the live chain)
        (, address usdgPool,) = _pools();
        vm.prank(DEPLOYER);
        reg.transferAdmin(FOUNDER);
        vm.startPrank(FOUNDER);
        reg.acceptAdmin();
        reg.setAssetPolicy(WETH, true, 0, 1e15, 100 ether);
        address wethPool = reg.createPool(_cfg(WETH, 1e15));
        vm.stopPrank();

        ShieldedBatchSwap b = new ShieldedBatchSwap(IShieldedPoolRegistry(address(reg)), SFA, 600, 86400);
        deal(USDG, address(b), 10e6); // what the pool pays the adapter before the callback
        bytes memory d = _intent(b, wethPool, 1e15);
        vm.prank(usdgPool);
        b.onShieldedWithdraw(USDG, 10e6, d);
        bytes32 id = b.batchId(b.currentEpoch(), USDG, SWAP_ROUTER02, 500, wethPool);
        uint256 end = (uint256(b.currentEpoch()) + 1) * 600;
        vm.warp(end);
        bool[] memory inc = new bool[](1);
        inc[0] = true;
        vm.expectRevert(abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterNotEnabled.selector, SWAP_ROUTER02));
        b.execute(id, inc);
        vm.expectRevert(ShieldedBatchSwap.RefundNotYet.selector);
        b.refundExpired(id);
        vm.warp(end + 86400);
        b.refundExpired(id); // value goes back as a note in the USDG pool, a day later
        assertEq(IERC20P3(USDG).balanceOf(address(b)), 0);
    }

    // ================================================================== RT3-P-05: fee routing into the live core

    /// RT3-P-05 (refuted: wiring correct). Pool deposit fees (POOL_DEPOSIT, read live: 25 bps) go to the live privacy
    /// sink and become FeeCollector receipts under the PRIVACY product, for ETH (NATIVE) and USDG. The sink is the active
    /// product adapter, both assets are listed, so nothing reverts or gets stuck on the privacy side.
    function test_fork_RT3P05_poolFeesReachCollectorUnderPrivacyProduct() public onlyFork {
        (address ethPool, address usdgPool,) = _pools();
        vm.prank(user);
        PrivacyPoolBase(payable(ethPool)).deposit{value: 1 ether}(address(0), 1 ether, 123);
        uint256 fee = PrivacyPoolBase(payable(ethPool)).accruedFees();
        assertEq(fee, 1 ether * PrivacyPoolBase(payable(ethPool)).depositFeeBps() / 10_000);
        assertGt(fee, 0);
        PrivacyPoolBase(payable(ethPool)).flushFees();
        bytes32 k = PRIVACY_SINK.flush(address(0));
        FeeCollector.Receipt memory r = COLLECTOR.getReceipt(k);
        assertEq(r.productId, PRIVACY_SINK.PRODUCT_ID());
        assertEq(r.asset, ECON_NATIVE);
        assertEq(r.amount, fee);

        deal(USDG, user, 100e6);
        vm.startPrank(user);
        IERC20P3(USDG).approve(usdgPool, 100e6);
        PrivacyPoolBase(payable(usdgPool)).deposit(USDG, 100e6, 456);
        vm.stopPrank();
        uint256 ufee = PrivacyPoolBase(payable(usdgPool)).accruedFees();
        PrivacyPoolBase(payable(usdgPool)).flushFees();
        bytes32 k2 = PRIVACY_SINK.flush(USDG);
        assertEq(COLLECTOR.getReceipt(k2).amount, ufee);
        assertEq(COLLECTOR.getReceipt(k2).productId, PRIVACY_SINK.PRODUCT_ID());
    }
}
