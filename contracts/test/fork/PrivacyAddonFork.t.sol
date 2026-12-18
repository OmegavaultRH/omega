// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {OmegaPrivacyDeployBase} from "../../script/deploy/OmegaPrivacyDeployBase.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../src/privacy/QuantumAuthPrivacyPool.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {IPoseidon2, IPoseidon3} from "../../src/privacy/interfaces/IPoseidon.sol";

interface IERC20A {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IWETH9A {
    function deposit() external payable;
}

interface ISwapRouter02A {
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

interface IQuoterV2A {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// @dev Stand-in for the ArbSys precompile (0x64), etched in forge's EVM. Anvil and forge have no ArbOS precompiles;
///      this one answers arbChainID() and records withdrawEth / sendTxToL1 so the test can check what a bridge-out
///      hands to the Arbitrum outbox path. It is the ONLY non-mainnet code on the fork besides the add-on itself.
contract ArbSysRecorder {
    event L2ToL1(address indexed destination, uint256 value, bytes data);

    uint256 public calls;
    address public lastDestination;
    uint256 public lastValue;

    function arbChainID() external view returns (uint256) {
        return block.chainid;
    }

    function withdrawEth(address destination) external payable returns (uint256) {
        lastDestination = destination;
        lastValue = msg.value;
        emit L2ToL1(destination, msg.value, "");
        return ++calls;
    }

    function sendTxToL1(address destination, bytes calldata data) external payable returns (uint256) {
        lastDestination = destination;
        lastValue = msg.value;
        emit L2ToL1(destination, msg.value, data);
        return ++calls;
    }
}

/// @dev Runs the add-on deploy exactly as DeployOmegaPrivacy does (same base contract, same functions), without
///      writing a deployments file.
contract PrivacyAddonHarness is OmegaPrivacyDeployBase {
    function deployAll() external returns (PCore memory c, PAddon memory a, uint256 passes) {
        _loadConfig();
        c = _loadCore();
        _loadVerifiers();
        _validatePrivacy(c);
        vm.startBroadcast(deployer);
        a = _deployPrivacyAddon(c);
        vm.stopBroadcast();
        _checkPrivacyAddon(c, a);
        require(checkFailures == 0, "add-on checks failed");
        passes = checkPasses;
    }
}

/// @title The privacy ADD-ON on a fork of Robinhood Chain mainnet (4663), on top of the LIVE core, end to end with
///        REAL PLONK proofs (keys from the public Hermez ptau) and a REAL ML-DSA-65 signature.
/// @notice Opt-in (OMEGA_PRIVACY_FORK=1, fork of 4663). Runner: script/privacy/fork-e2e.sh. Everything
///         runs in forge's in-memory EVM on top of the fork; nothing is signed or broadcast. Synthetic addresses only.
///         Flows: deposits into the ETH and USDG pools, private send to a receive code (+ the receiver's withdrawal),
///         shielded swap ETH note → live Uniswap v3 WETH/USDG → USDG note, private bridge-out through ArbSys,
///         a QuantumAuth pool deposit + spend with an ML-DSA-65 signature, ragequit, a relayed withdrawal; then every
///         fee is flushed and the FeeCollector deltas are compared with the exact expected amounts.
contract PrivacyAddonForkTest is Test {
    address internal constant NATIVE = address(0);
    address internal constant ECON_NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    address internal constant POSTMAN = 0x5Afe0000000000000000000000000000000A5b02;
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant DEPTH = 20;
    string internal constant MLDSA_LABEL = "privacy-addon-fork-q1";

    bool internal active;
    OmegaPrivacyDeployBase.PCore internal core;
    address internal registry;
    OmegaPrivacyPool internal ethPool;
    OmegaPrivacyPool internal usdgPool;
    QuantumAuthPrivacyPool internal qEthPool;
    ShieldedSwapAdapter internal swapA;
    ShieldedSendAdapter internal sendA;
    ShieldedBridgeAdapter internal bridgeA;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;
    ArbSysRecorder internal arbsys;

    address internal relayer = makeAddr("privacy-fork-relayer");
    address internal anyone = makeAddr("privacy-fork-anyone");

    struct Note {
        address pool;
        uint256 value;
        uint256 label;
        uint256 nullifier;
        uint256 secret;
        uint256 authKeyHash;
        uint256 commitment;
        uint256 leafIndex;
    }

    mapping(address => uint256[]) internal leaves;
    mapping(address => uint256[]) internal approved;

    // expected fee flows (exact)
    uint256 internal expEthPoolFees;
    uint256 internal expUsdgPoolFees;
    uint256 internal expQEthPoolFees;
    uint256 internal expSinkEth; // shielded-action fees in ETH pushed to the privacy sink
    uint256 internal expCollectorWeth; // OmegaSwapFeeAdapter fee (WETH) straight to the FeeCollector

    function setUp() public {
        active = block.chainid == 4663 && vm.envOr("OMEGA_PRIVACY_FORK", false);
        if (!active) return;
        // The core OmegaSwapFeeAdapter's SwapRouter02 timelock (2 days from the core deploy): wait it out, then anyone enables it.
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076);
        uint64 eta = fa.routerEta(SWAP_ROUTER02);
        if (!fa.routerEnabled(SWAP_ROUTER02)) {
            if (block.timestamp < eta) vm.warp(eta);
            vm.prank(anyone);
            fa.enableRouter(SWAP_ROUTER02);
        }
        ArbSysRecorder rec = new ArbSysRecorder();
        vm.etch(address(0x64), address(rec).code);
        arbsys = ArbSysRecorder(address(0x64));

        vm.setEnv("OMEGA_DEPLOY_CONFIG", "test/fork/fixtures/privacy-addon.fork.config.json");
        vm.setEnv("OMEGA_CORE_DEPLOYMENT", "deployments/4663/omega.json");
        PrivacyAddonHarness hx = new PrivacyAddonHarness();
        (OmegaPrivacyDeployBase.PCore memory c, OmegaPrivacyDeployBase.PAddon memory a, uint256 passes) = hx.deployAll();
        core = c;
        registry = a.registry;
        ethPool = OmegaPrivacyPool(payable(a.pools[0]));
        usdgPool = OmegaPrivacyPool(payable(a.pools[1]));
        qEthPool = QuantumAuthPrivacyPool(payable(a.pools[2]));
        swapA = ShieldedSwapAdapter(payable(a.shieldedSwapAdapter));
        sendA = ShieldedSendAdapter(payable(a.shieldedSendAdapter));
        bridgeA = ShieldedBridgeAdapter(payable(a.shieldedBridgeAdapter));
        h2 = IPoseidon2(a.poseidon2);
        h3 = IPoseidon3(a.poseidon3);
        console2.log("add-on deployed on the fork, checks passed:", passes);

        // Founder follow-up printed by the plan: accept the registry admin role.
        PrivacyPoolRegistry r = PrivacyPoolRegistry(registry);
        assertEq(r.pendingAdmin(), FOUNDER);
        vm.prank(FOUNDER);
        r.acceptAdmin();
        assertEq(r.admin(), FOUNDER);
    }

    modifier onlyFork() {
        if (!active) {
            vm.skip(true);
            return;
        }
        _;
    }

    // ================================================================== the end-to-end run

    // state shared by the steps (kept in storage: one test, many steps)
    mapping(string => Note) internal notes;
    uint16 internal depositBps;
    uint16 internal relayBps;
    uint256 internal constant RELAY_FEE = 0.001 ether;
    bytes internal pqPk;
    uint256 internal akh;

    function test_fork_privacyAddon_endToEnd_realProofs() public onlyFork {
        uint256 collEth0 = address(core.feeCollector).balance;
        uint256 collUsdg0 = IERC20A(USDG).balanceOf(core.feeCollector);
        uint256 collWeth0 = IERC20A(WETH).balanceOf(core.feeCollector);
        depositBps = OmegaFeeConfig(core.feeConfig).feeBps(keccak256("POOL_DEPOSIT"));
        relayBps = OmegaFeeConfig(core.feeConfig).feeBps(keccak256("RELAY_MARGIN"));
        assertEq(depositBps, 25, "live POOL_DEPOSIT");
        assertEq(relayBps, 10, "live RELAY_MARGIN");

        _stepDeposits();
        _stepSendToReceiveCode();
        _stepShieldedSwap();
        _stepBridgeOut();
        _stepQuantumSpend();
        _stepRagequit();
        _stepRelayedWithdraw();
        _stepFees(collEth0, collUsdg0, collWeth0);
    }

    function _stepDeposits() internal {
        // ETH pool (5 notes), USDG pool (1 note), quantum ETH pool (1 note)
        address alice = makeAddr("alice");
        notes["swap"] = _depositEth(ethPool, alice, 1 ether, "swap");
        notes["send"] = _depositEth(ethPool, makeAddr("carol"), 0.4 ether, "send");
        notes["bridge"] = _depositEth(ethPool, makeAddr("dave"), 0.3 ether, "bridge");
        notes["ragequit"] = _depositEth(ethPool, makeAddr("erin"), 0.2 ether, "ragequit");
        notes["relay"] = _depositEth(ethPool, makeAddr("frank"), 0.25 ether, "relay");
        notes["usdg"] = _depositUsdg(alice, 100e6, "usdg");
        pqPk = _mldsaPk();
        akh = qEthPool.authKeyHashOf(pqPk);
        notes["quantum"] = _depositQuantumEth(makeAddr("grace"), 0.15 ether, akh, "quantum");
        console2.log("deposits: ETH pool fees (wei)", expEthPoolFees);
        console2.log("deposits: USDG pool fees (6 dec)", expUsdgPoolFees);
        console2.log("deposits: quantum ETH pool fees (wei)", expQEthPoolFees);
        // ASP: the postman approves the direct deposits
        _publishAsp(address(ethPool));
        _publishAsp(address(usdgPool));
        _publishAsp(address(qEthPool));
    }

    /// Private send to a receive code (bob's note in the same pool), then bob withdraws it through a relay.
    function _stepSendToReceiveCode() internal {
        address bob = makeAddr("bob");
        uint256 bobN = _seed("bob/nullifier");
        uint256 bobS = _seed("bob/secret");
        bytes memory data = sendA.encodeNote(
            address(ethPool), h2.poseidon([bobN, bobS]), keccak256(abi.encode(bob, bytes32("bob-exit-salt"))), relayBps
        );
        Note memory nSend = notes["send"];
        _spendClassical(ethPool, nSend, _w(address(sendA), RELAY_FEE, data));
        uint256 amount = nSend.value - RELAY_FEE;
        uint256 fee = amount * relayBps / 10_000;
        expSinkEth += fee;
        uint256 delivered = amount - fee;
        uint256 depFee = delivered * depositBps / 10_000;
        expEthPoolFees += depFee;
        Note memory bobNote = _adapterNote(ethPool, delivered - depFee, bobN, bobS, 0);
        assertEq(ethPool.depositors(bobNote.label), address(sendA), "receive-code note made by the send adapter");
        // ASP policy for adapter-created labels (RT2-P-04): the paying pool is the official ETH pool, so approve.
        _publishAsp(address(ethPool));
        address bobFresh = makeAddr("bob-fresh");
        _spendClassical(ethPool, bobNote, _w(bobFresh, RELAY_FEE, ""));
        assertEq(bobFresh.balance, bobNote.value - RELAY_FEE, "bob received his note");
        console2.log("private send: Omega fee (wei)", fee);
        console2.log("private send: note value received by bob (wei)", bobNote.value);
    }

    /// Shielded swap: alice's ETH note -> live Uniswap v3 WETH/USDG 0.05% -> new USDG note.
    function _stepShieldedSwap() internal {
        (uint16 sur, uint16 adapterBps, uint16 eff) = swapA.feeSplitBps();
        assertEq(sur, 20);
        assertEq(adapterBps, 30);
        Note memory nSwap = notes["swap"];
        uint256 amount = nSwap.value - RELAY_FEE;
        uint256 surcharge = amount * sur / 10_000;
        uint256 adapterFee = OmegaSwapFeeAdapter(core.swapFeeAdapter).quoteFee(amount - surcharge);
        (uint256 quoted,,,) = IQuoterV2A(QUOTER_V2).quoteExactInputSingle(
            IQuoterV2A.QuoteExactInputSingleParams(WETH, USDG, amount - surcharge - adapterFee, 500, 0)
        );
        assertGt(quoted, 0, "no WETH/USDG liquidity");
        uint256 oN = _seed("swap-out/nullifier");
        uint256 oS = _seed("swap-out/secret");
        ShieldedSwapAdapter.SwapAction memory act = ShieldedSwapAdapter.SwapAction({
            router: SWAP_ROUTER02,
            poolFee: 500,
            minAmountOut: quoted * 99 / 100,
            deadline: uint64(block.timestamp + 20 minutes),
            outputPool: address(usdgPool),
            outputPrecommitment: h2.poseidon([oN, oS]),
            exitCommitment: keccak256(abi.encode(makeAddr("alice"), bytes32("swap-exit"))),
            maxFeeBps: eff
        });
        uint256 usdgBefore = IERC20A(USDG).balanceOf(address(usdgPool));
        _spendClassical(ethPool, nSwap, _w(address(swapA), RELAY_FEE, abi.encode(act)));
        uint256 out = IERC20A(USDG).balanceOf(address(usdgPool)) - usdgBefore;
        assertGe(out, quoted * 99 / 100, "slippage bound");
        expSinkEth += surcharge;
        expCollectorWeth += adapterFee;
        uint256 depFee = out * depositBps / 10_000;
        expUsdgPoolFees += depFee;
        Note memory outNote = _adapterNote(usdgPool, out - depFee, oN, oS, 0);
        assertEq(usdgPool.depositors(outNote.label), address(swapA));
        console2.log("shielded swap: ETH in after relay fee (wei)", amount);
        console2.log("shielded swap: surcharge 20 bps (wei ETH)", surcharge);
        console2.log("shielded swap: OmegaSwapFeeAdapter 30 bps (wei WETH)", adapterFee);
        console2.log("shielded swap: USDG out into the new note (6 dec)", out);
    }

    /// Private bridge-out: dave's ETH note -> ArbSys.withdrawEth(l1 recipient).
    function _stepBridgeOut() internal {
        address l1Recipient = makeAddr("dave-on-ethereum");
        Note memory nBridge = notes["bridge"];
        uint256 amount = nBridge.value - RELAY_FEE;
        uint256 fee = amount * relayBps / 10_000;
        uint256 callsBefore = arbsys.calls();
        _spendClassical(ethPool, nBridge, _w(address(bridgeA), RELAY_FEE, bridgeA.encode(l1Recipient, address(0), relayBps)));
        expSinkEth += fee;
        assertEq(arbsys.calls(), callsBefore + 1, "one L2->L1 message");
        assertEq(arbsys.lastDestination(), l1Recipient, "bridged to the L1 recipient");
        assertEq(arbsys.lastValue(), amount - fee, "bridged value after the Omega fee");
        console2.log("bridge-out: Omega fee (wei)", fee);
        console2.log("bridge-out: value handed to ArbSys.withdrawEth (wei)", amount - fee);
    }

    /// Quantum pool: spend with the withdraw_pq_main proof + an ML-DSA-65 signature from the note's one-time key.
    function _stepQuantumSpend() internal {
        Note memory nQ = notes["quantum"];
        address to = makeAddr("grace-fresh");
        PrivacyPoolBase.Withdrawal memory w = _w(to, RELAY_FEE, "");
        (uint256[24] memory proof, uint256[] memory pubD) = abi.decode(_ffiProve("withdraw", _spec(nQ, "withdraw_pq_main", qEthPool.computeContext(w))), (uint256[24], uint256[]));
        uint256[7] memory pub;
        for (uint256 i = 0; i < 7; ++i) pub[i] = pubD[i];
        assertEq(pub[6], akh, "proof bound to the note's ML-DSA key");
        // a signature over another statement is refused
        uint256[7] memory other;
        for (uint256 i = 0; i < 7; ++i) other[i] = pub[i];
        other[2] = pub[2] - 1;
        bytes memory badSig = _mldsaSign(qEthPool.withdrawAuthMessage(other));
        vm.prank(relayer);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        qEthPool.withdraw(w, proof, pub, pqPk, badSig);
        bytes memory sig = _mldsaSign(qEthPool.withdrawAuthMessage(pub));
        uint256 g = gasleft();
        vm.prank(relayer);
        qEthPool.withdraw(w, proof, pub, pqPk, sig);
        console2.log("quantum pool spend gas (PLONK + ML-DSA-65)", g - gasleft());
        assertEq(to.balance, nQ.value - RELAY_FEE, "quantum note withdrawn");
        assertTrue(qEthPool.spentNullifiers(pub[1]));
    }

    /// Ragequit: erin exits her own note with a ragequit proof (no ASP needed).
    function _stepRagequit() internal {
        Note memory nRage = notes["ragequit"];
        address erin = makeAddr("erin");
        assertEq(ethPool.depositors(nRage.label), erin, "erin is the depositor of her label");
        uint256 before = erin.balance;
        string memory spec = string.concat(
            '{"value":"', vm.toString(nRage.value), '","label":"', vm.toString(nRage.label), '","nullifier":"',
            vm.toString(nRage.nullifier), '","secret":"', vm.toString(nRage.secret), '","context":"',
            vm.toString(ethPool.ragequitContext(erin)), '"}'
        );
        (uint256[24] memory proof, uint256[5] memory pub) = abi.decode(_ffiProve("ragequit", spec), (uint256[24], uint256[5]));
        address notErin = makeAddr("not-erin");
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        vm.prank(notErin);
        ethPool.ragequit(proof, pub);
        vm.prank(erin);
        ethPool.ragequit(proof, pub);
        assertEq(erin.balance - before, nRage.value, "ragequit pays the whole note");
    }

    /// Plain relayed withdrawal of frank's note to a fresh address.
    function _stepRelayedWithdraw() internal {
        address to = makeAddr("frank-fresh");
        Note memory n = notes["relay"];
        _spendClassical(ethPool, n, _w(to, RELAY_FEE, ""));
        assertEq(to.balance, n.value - RELAY_FEE);
        // the USDG note stays in the pool (alice keeps it)
        assertTrue(usdgPool.knownCommitments(notes["usdg"].commitment));
    }

    /// Fees: pools -> privacy sink -> FeeCollector; exact amounts.
    function _stepFees(uint256 collEth0, uint256 collUsdg0, uint256 collWeth0) internal {
        assertEq(ethPool.accruedFees(), expEthPoolFees, "ETH pool accrued deposit fees");
        assertEq(usdgPool.accruedFees(), expUsdgPoolFees, "USDG pool accrued deposit fees");
        assertEq(qEthPool.accruedFees(), expQEthPoolFees, "quantum pool accrued deposit fees");
        vm.startPrank(anyone);
        ethPool.flushFees();
        usdgPool.flushFees();
        qEthPool.flushFees();
        OmegaFeeSink(payable(core.privacyFeeSink)).flush(NATIVE);
        OmegaFeeSink(payable(core.privacyFeeSink)).flush(USDG);
        vm.stopPrank();
        uint256 ethToCollector = address(core.feeCollector).balance - collEth0;
        uint256 usdgToCollector = IERC20A(USDG).balanceOf(core.feeCollector) - collUsdg0;
        uint256 wethToCollector = IERC20A(WETH).balanceOf(core.feeCollector) - collWeth0;
        assertEq(ethToCollector, expEthPoolFees + expQEthPoolFees + expSinkEth, "ETH fees in the FeeCollector");
        assertEq(usdgToCollector, expUsdgPoolFees, "USDG fees in the FeeCollector");
        assertEq(wethToCollector, expCollectorWeth, "swap fee (WETH) in the FeeCollector");
        assertEq(address(core.privacyFeeSink).balance, 0);
        assertEq(IERC20A(USDG).balanceOf(core.privacyFeeSink), 0);
        console2.log("FeeCollector +ETH (wei): pool deposit fees", expEthPoolFees + expQEthPoolFees);
        console2.log("FeeCollector +ETH (wei): send / swap surcharge / bridge fees", expSinkEth);
        console2.log("FeeCollector +ETH total (wei)", ethToCollector);
        console2.log("FeeCollector +USDG (6 dec): pool deposit fees", usdgToCollector);
        console2.log("FeeCollector +WETH (wei): OmegaSwapFeeAdapter 30 bps", wethToCollector);
        // adapters keep nothing
        assertEq(address(swapA).balance + address(sendA).balance + address(bridgeA).balance, 0);
        assertEq(IERC20A(WETH).balanceOf(address(swapA)) + IERC20A(USDG).balanceOf(address(swapA)), 0);
    }

    // ================================================================== helpers: deposits

    function _seed(string memory tag) internal pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked("omega-privacy-addon-fork/", tag))) % R;
    }

    function _depositEth(OmegaPrivacyPool pool, address who, uint256 value, string memory tag) internal returns (Note memory n) {
        n.pool = address(pool);
        n.nullifier = _seed(string.concat(tag, "/nullifier"));
        n.secret = _seed(string.concat(tag, "/secret"));
        vm.deal(who, value);
        uint256 pre = h2.poseidon([n.nullifier, n.secret]); // before the prank (an external call would consume it)
        vm.prank(who);
        n.commitment = pool.deposit{value: value}(NATIVE, value, pre);
        uint256 fee = value * pool.depositFeeBps() / 10_000;
        expEthPoolFees += fee;
        _record(n, value - fee);
    }

    function _depositUsdg(address who, uint256 value, string memory tag) internal returns (Note memory n) {
        // USDG through the live Uniswap v3 pool (no balance cheats on the real token).
        vm.deal(who, 1 ether);
        vm.startPrank(who);
        IWETH9A(WETH).deposit{value: 1 ether}();
        IERC20A(WETH).approve(SWAP_ROUTER02, 1 ether);
        uint256 got = ISwapRouter02A(SWAP_ROUTER02).exactInputSingle(
            ISwapRouter02A.ExactInputSingleParams(WETH, USDG, 500, who, 1 ether, 1, 0)
        );
        require(got >= value, "swap gave too little USDG");
        n.pool = address(usdgPool);
        n.nullifier = _seed(string.concat(tag, "/nullifier"));
        n.secret = _seed(string.concat(tag, "/secret"));
        IERC20A(USDG).approve(address(usdgPool), value);
        n.commitment = usdgPool.deposit(USDG, value, h2.poseidon([n.nullifier, n.secret]));
        vm.stopPrank();
        uint256 fee = value * usdgPool.depositFeeBps() / 10_000;
        expUsdgPoolFees += fee;
        _record(n, value - fee);
    }

    function _depositQuantumEth(address who, uint256 value, uint256 akh_, string memory tag) internal returns (Note memory n) {
        n.pool = address(qEthPool);
        n.nullifier = _seed(string.concat(tag, "/nullifier"));
        n.secret = _seed(string.concat(tag, "/secret"));
        n.authKeyHash = akh_;
        vm.deal(who, value);
        uint256 pre = h3.poseidon([n.nullifier, n.secret, akh_]);
        vm.prank(who);
        n.commitment = qEthPool.deposit{value: value}(NATIVE, value, pre);
        uint256 fee = value * qEthPool.depositFeeBps() / 10_000;
        expQEthPoolFees += fee;
        _record(n, value - fee);
    }

    /// @dev Book-keeping of a deposit the test just made (label from the pool's nonce, leaf = its commitment).
    function _record(Note memory n, uint256 noteValue) internal {
        PrivacyPoolBase p = PrivacyPoolBase(payable(n.pool));
        n.value = noteValue;
        n.label = uint256(keccak256(abi.encodePacked(p.SCOPE(), p.depositNonce()))) % R;
        require(p.knownCommitments(n.commitment), "deposit commitment unknown");
        n.leafIndex = leaves[n.pool].length;
        leaves[n.pool].push(n.commitment);
        approved[n.pool].push(n.label);
    }

    /// @dev A note an adapter deposited in this transaction (receive-code send, swap output).
    function _adapterNote(OmegaPrivacyPool pool, uint256 noteValue, uint256 nul, uint256 sec, uint256 akh)
        internal
        returns (Note memory n)
    {
        n.pool = address(pool);
        n.nullifier = nul;
        n.secret = sec;
        n.authKeyHash = akh;
        uint256 label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), pool.depositNonce()))) % R;
        n.commitment = h3.poseidon([noteValue, label, h2.poseidon([nul, sec])]);
        _record(n, noteValue);
    }

    // ================================================================== helpers: ASP, spends

    function _publishAsp(address pool) internal {
        uint256 root = _root(approved[pool]);
        vm.prank(POSTMAN);
        PrivacyPoolBase(payable(pool)).setAspRoot(root, bytes32("privacy-addon-fork-asp"));
    }

    function _root(uint256[] memory ls) internal view returns (uint256) {
        uint256[] memory cur = ls;
        uint256 z = 0;
        for (uint256 lvl = 0; lvl < DEPTH; ++lvl) {
            uint256[] memory next = new uint256[]((cur.length + 1) / 2);
            for (uint256 i = 0; i < next.length; ++i) {
                uint256 right = 2 * i + 1 < cur.length ? cur[2 * i + 1] : z;
                next[i] = h2.poseidon([cur[2 * i], right]);
            }
            z = h2.poseidon([z, z]);
            cur = next.length == 0 ? new uint256[](0) : next;
        }
        return cur.length == 0 ? z : cur[0];
    }

    function _w(address recipient, uint256 fee, bytes memory data) internal view returns (PrivacyPoolBase.Withdrawal memory) {
        return PrivacyPoolBase.Withdrawal({processor: relayer, recipient: recipient, feeRecipient: relayer, relayFee: fee, data: data});
    }

    function _spendClassical(OmegaPrivacyPool pool, Note memory n, PrivacyPoolBase.Withdrawal memory w) internal {
        string memory spec = _spec(n, "withdraw_main", pool.computeContext(w));
        (uint256[24] memory proof, uint256[] memory pubD) = abi.decode(_ffiProve("withdraw", spec), (uint256[24], uint256[]));
        uint256[6] memory pub;
        for (uint256 i = 0; i < 6; ++i) pub[i] = pubD[i];
        uint256 relayerBefore = relayer.balance;
        vm.prank(relayer);
        pool.withdraw(w, proof, pub);
        assertTrue(pool.spentNullifiers(pub[1]), "nullifier spent");
        assertEq(relayer.balance - relayerBefore, w.relayFee, "relay fee to the relayer");
        // replay is refused
        vm.prank(relayer);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.withdraw(w, proof, pub);
    }

    function _spec(Note memory n, string memory circuit, uint256 context) internal view returns (string memory) {
        return string.concat(
            '{"circuit":"', circuit, '","leaves":', _arr(leaves[n.pool]), ',"aspLabels":', _arr(approved[n.pool]),
            ',"leafIndex":', vm.toString(n.leafIndex), ',"value":"', vm.toString(n.value), '","label":"', vm.toString(n.label),
            string.concat(
                '","nullifier":"', vm.toString(n.nullifier), '","secret":"', vm.toString(n.secret), '","authKeyHash":"',
                vm.toString(n.authKeyHash), '","withdrawn":"', vm.toString(n.value), '","context":"', vm.toString(context),
                '","changeNullifier":"1","changeSecret":"2","changeAuthKeyHash":"0","skipChange":true}'
            )
        );
    }

    function _arr(uint256[] storage xs) internal view returns (string memory s) {
        s = "[";
        for (uint256 i = 0; i < xs.length; ++i) s = string.concat(s, i == 0 ? '"' : ',"', vm.toString(xs[i]), '"');
        s = string.concat(s, "]");
    }

    function _ffiProve(string memory cmd, string memory spec) internal returns (bytes memory) {
        string[] memory a = new string[](4);
        a[0] = "node";
        a[1] = "test/privacy/scripts/addon-prover.cjs";
        a[2] = cmd;
        a[3] = spec;
        return vm.ffi(a);
    }

    function _mldsaPk() internal returns (bytes memory) {
        string[] memory a = new string[](4);
        a[0] = "node";
        a[1] = "script/deploy/mldsa-testkey.mjs";
        a[2] = "pk";
        a[3] = MLDSA_LABEL;
        return vm.ffi(a);
    }

    function _mldsaSign(bytes memory message) internal returns (bytes memory) {
        string[] memory a = new string[](5);
        a[0] = "node";
        a[1] = "script/deploy/mldsa-testkey.mjs";
        a[2] = "signmsg";
        a[3] = MLDSA_LABEL;
        a[4] = vm.toString(message);
        return vm.ffi(a);
    }
}
