// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {Test, console2} from "forge-std/Test.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {IShieldedPoolRegistry, IShieldedRagequitPool} from "../../src/privacy/interfaces/IShieldedAction.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier
} from "../../src/privacy/interfaces/IPoseidon.sol";
import {RagequitVerifier} from "../../src/privacy/generated/RagequitVerifier.sol";
import {PoseidonBytecode} from "../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {MockFeeSink} from "../privacy/PrivacyMocks.sol";
import {MockPoolRegistry} from "../privacy/actions/ShieldedMocks.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IQuoterV2F {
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

/// @title Shielded swap on a LOCAL anvil fork of Robinhood Chain mainnet (4663): WETH note → real Uniswap v3
///        SwapRouter02 (WETH/USDG 0.05 %) → USDG note, with REAL PLONK proofs from the circuits/build zkeys
///        (generated at test time via ffi, because the proof's context binds the live quote's minAmountOut and the
///        fork's chain id / pool addresses).
/// @notice Opt-in; skipped unless the fork is 4663 and OMEGA_SHIELDED_FORK=1. Nothing is signed or broadcast: all
///         actions run in forge's in-memory EVM on top of the fork. Synthetic addresses only.
///
///   anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8945 &
///   OMEGA_SHIELDED_FORK=1 forge test --match-path test/fork/ShieldedSwapFork.t.sol --fork-url http://127.0.0.1:8945 --ffi -vv
contract ShieldedSwapForkTest is Test {
    // Robinhood Chain 4663 (packages/chain/src/uniswap.ts UNISWAP_V3_DEPLOYMENTS; USDG from deploy/fork-dryrun.config.json)
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant SWAP_ROUTER02 = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    uint24 internal constant FEE_TIER = 500;
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    bytes32 internal constant PRODUCT = keccak256("omega.product.dex.swap.v3.shielded-fork");

    bool internal active;
    address internal admin = makeAddr("fork-admin");
    address internal postman = makeAddr("fork-postman");
    address internal relayer = makeAddr("fork-relayer");
    address internal exitOwner = makeAddr("fork-exit-owner");
    bytes32 internal constant EXIT_SALT = bytes32("fork-exit-salt");

    IPoseidon2 internal h2;
    AssetRegistry internal areg;
    FeeCollector internal collector;
    OmegaSwapFeeAdapter internal feeAdapter;
    MockPoolRegistry internal preg;
    OmegaPrivacyPool internal wethPool;
    OmegaPrivacyPool internal usdgPool;
    ShieldedSwapAdapter internal swapA;

    struct Note {
        uint256 value;
        uint256 label;
        uint256 nullifier;
        uint256 secret;
        uint256 commitment;
    }

    Note[] internal notes;

    function setUp() public {
        active = block.chainid == 4663 && vm.envOr("OMEGA_SHIELDED_FORK", false);
        if (!active) return;
        require(SWAP_ROUTER02.code.length > 0 && QUOTER_V2.code.length > 0, "not a 4663 fork");

        IPoseidon1 h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        IPoseidon3 h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        IWithdrawVerifier verifier = IWithdrawVerifier(address(new WithdrawVerifier())); // REAL PLONK verifier
        IRagequitVerifier rqVerifier = IRagequitVerifier(address(new RagequitVerifier())); // REAL (revision 2)
        MockFeeSink sink = new MockFeeSink();

        // economics + DEX fee adapter (fresh, local to the fork)
        areg = new AssetRegistry(admin);
        collector = new FeeCollector(admin, areg);
        feeAdapter = new OmegaSwapFeeAdapter(admin, collector, PRODUCT, 30, 2 days);
        vm.startPrank(admin);
        areg.grantRole(areg.ASSET_MANAGER_ROLE(), admin);
        collector.grantRole(collector.PRODUCT_MANAGER_ROLE(), admin);
        collector.bindRouter(makeAddr("fork-revenue-router"));
        areg.listAsset(WETH, AssetRegistry.TokenClass.StandardERC20, 7);
        areg.listAsset(USDG, AssetRegistry.TokenClass.StandardERC20, 7);
        collector.registerProduct(PRODUCT, address(feeAdapter), keccak256("shielded fork test"));
        feeAdapter.grantRole(feeAdapter.ROUTER_MANAGER_ROLE(), admin);
        feeAdapter.proposeRouter(SWAP_ROUTER02);
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        feeAdapter.enableRouter(SWAP_ROUTER02);

        // privacy pools + shielded swap adapter
        preg = new MockPoolRegistry();
        wethPool = new OmegaPrivacyPool(WETH, 50, IFeeSink(address(sink)), postman, 0.001 ether, h1, h2, h3, verifier, rqVerifier, address(0));
        usdgPool = new OmegaPrivacyPool(USDG, 50, IFeeSink(address(sink)), postman, 1e6, h1, h2, h3, verifier, rqVerifier, address(0));
        preg.set(address(wethPool), true);
        preg.set(address(usdgPool), true);
        swapA = new ShieldedSwapAdapter(IShieldedPoolRegistry(address(preg)), feeAdapter, WETH, IOmegaFeeConfig(address(0)), address(0));

        // three depositors (tiny anonymity set: this is a mechanics test, not a privacy measurement)
        for (uint256 i = 0; i < 3; i++) {
            address who = makeAddr(string.concat("fork-depositor-", vm.toString(i)));
            uint256 amount = 0.05 ether * (i + 1);
            Note memory n;
            n.nullifier = uint256(keccak256(abi.encode("fork-nullifier", i))) % R;
            n.secret = uint256(keccak256(abi.encode("fork-secret", i))) % R;
            uint256 pre = h2.poseidon([n.nullifier, n.secret]);
            deal(WETH, who, amount);
            vm.startPrank(who);
            IERC20F(WETH).approve(address(wethPool), amount);
            n.commitment = wethPool.deposit(WETH, amount, pre);
            vm.stopPrank();
            n.value = amount - amount * 50 / 10_000;
            n.label = uint256(keccak256(abi.encodePacked(wethPool.SCOPE(), wethPool.depositNonce()))) % R;
            notes.push(n);
        }
        uint256[] memory labels = new uint256[](3);
        for (uint256 i = 0; i < 3; i++) labels[i] = notes[i].label;
        uint256 aspRoot = _root(labels); // computed before the prank (external calls would consume it)
        vm.prank(postman);
        wethPool.setAspRoot(aspRoot, bytes32("fork-asp"));
    }

    modifier onlyFork() {
        if (!active) {
            vm.skip(true);
            return;
        }
        _;
    }

    uint256 internal quoted;
    uint256 internal outPre;
    uint64 internal deadline;

    function test_fork_shieldedSwap_wethNote_to_usdgNote_realProof() public onlyFork {
        Note memory n = notes[1];
        uint256 amount = n.value - 0.0005 ether;
        (quoted,,,) = IQuoterV2F(QUOTER_V2).quoteExactInputSingle(
            IQuoterV2F.QuoteExactInputSingleParams(WETH, USDG, amount - feeAdapter.quoteFee(amount), FEE_TIER, 0)
        );
        assertGt(quoted, 0, "no WETH/USDG liquidity on the fork");
        outPre = h2.poseidon([uint256(keccak256("fork-out-nullifier")) % R, uint256(keccak256("fork-out-secret")) % R]);
        deadline = uint64(block.timestamp + 20 minutes);

        _badMinOutLeavesNoteUnspent(n);
        (PrivacyPoolBase.Withdrawal memory w, uint256[24] memory proof, uint256[6] memory pub) =
            _honestSpend(n, amount);

        // replay is impossible
        vm.prank(relayer);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        wethPool.withdraw(w, proof, pub);
    }

    /// minOut above the live quote: the whole spend reverts and the note stays unspent.
    function _badMinOutLeavesNoteUnspent(Note memory n) internal {
        PrivacyPoolBase.Withdrawal memory bad = _w(_data(quoted * 2, deadline, outPre));
        (uint256[24] memory pb, uint256[6] memory pubBad) = _prove(n, 1, bad);
        vm.prank(relayer);
        vm.expectRevert(bytes("Too little received"));
        wethPool.withdraw(bad, pb, pubBad);
        assertFalse(wethPool.spentNullifiers(pubBad[1]));
    }

    function _honestSpend(Note memory n, uint256 amount)
        internal
        returns (PrivacyPoolBase.Withdrawal memory w, uint256[24] memory proof, uint256[6] memory pub)
    {
        w = _w(_data(quoted * 99 / 100, deadline, outPre));
        (proof, pub) = _prove(n, 1, w);

        // a relayer that edits the data (e.g. lowers minOut to sandwich) breaks the context binding
        PrivacyPoolBase.Withdrawal memory edited = _w(_data(1, deadline, outPre));
        vm.prank(relayer);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        wethPool.withdraw(edited, proof, pub);

        uint256 collectorWeth = IERC20F(WETH).balanceOf(address(collector));
        uint256 usdgPoolBefore = IERC20F(USDG).balanceOf(address(usdgPool));
        uint256 g = gasleft();
        vm.prank(relayer);
        wethPool.withdraw(w, proof, pub);
        uint256 gasUsed = g - gasleft();

        uint256 out = IERC20F(USDG).balanceOf(address(usdgPool)) - usdgPoolBefore;
        assertTrue(wethPool.spentNullifiers(pub[1]));
        assertTrue(usdgPool.usedPrecommitments(outPre), "USDG note not created");
        assertGe(out, quoted * 99 / 100);
        assertEq(IERC20F(WETH).balanceOf(address(collector)) - collectorWeth, feeAdapter.quoteFee(amount), "Omega fee");
        assertEq(IERC20F(WETH).balanceOf(relayer), 0.0005 ether);
        _assertAdapterEmptyAndPoolsSolvent();
        // the output note's on-chain depositor is the adapter, not the WETH depositor
        uint256 outLabel = uint256(keccak256(abi.encodePacked(usdgPool.SCOPE(), uint256(1)))) % R;
        assertEq(usdgPool.depositors(outLabel), address(swapA));

        console2.log("shielded swap: WETH in (after relay fee)", amount);
        console2.log("shielded swap: USDG out (into new note)", out);
        console2.log("shielded swap: withdraw+swap+deposit gas", gasUsed);

        // the USDG pool's ASP never approved anything: the exit owner still gets the full output note back
        assertEq(usdgPool.aspRoot(), 0);
        uint256 value = out - out * 50 / 10_000;
        (uint256[24] memory ep, uint256[5] memory epub) = _proveRagequit(
            value, outLabel, uint256(keccak256("fork-out-nullifier")) % R, uint256(keccak256("fork-out-secret")) % R,
            usdgPool.ragequitContext(address(swapA))
        );
        vm.prank(exitOwner);
        swapA.exitRagequit(address(usdgPool), ep, epub, EXIT_SALT);
        assertEq(IERC20F(USDG).balanceOf(exitOwner), value, "exit owner got the full USDG note");
        _assertAdapterEmptyAndPoolsSolvent();
    }

    function _assertAdapterEmptyAndPoolsSolvent() internal view {
        assertEq(IERC20F(WETH).balanceOf(address(swapA)), 0, "adapter kept WETH");
        assertEq(IERC20F(USDG).balanceOf(address(swapA)), 0, "adapter kept USDG");
        assertEq(address(swapA).balance, 0, "adapter kept ETH");
        assertGe(IERC20F(WETH).balanceOf(address(wethPool)), wethPool.totalNoteValue() + wethPool.accruedFees());
        assertGe(IERC20F(USDG).balanceOf(address(usdgPool)), usdgPool.totalNoteValue() + usdgPool.accruedFees());
    }

    // ------------------------------------------------------------------ helpers

    function _data(uint256 minOut, uint64 dl, uint256 pre) internal view returns (bytes memory) {
        return abi.encode(ShieldedSwapAdapter.SwapAction(SWAP_ROUTER02, FEE_TIER, minOut, dl, address(usdgPool), pre, keccak256(abi.encode(exitOwner, EXIT_SALT)), 100));
    }

    function _w(bytes memory data) internal view returns (PrivacyPoolBase.Withdrawal memory) {
        return PrivacyPoolBase.Withdrawal({
            processor: relayer, recipient: address(swapA), feeRecipient: relayer, relayFee: 0.0005 ether, data: data
        });
    }

    function _prove(Note memory n, uint256 leafIndex, PrivacyPoolBase.Withdrawal memory w)
        internal
        returns (uint256[24] memory proof, uint256[6] memory pub)
    {
        string memory leaves = "[";
        string memory labels = "[";
        for (uint256 i = 0; i < notes.length; i++) {
            string memory sep = i == 0 ? "" : ",";
            leaves = string.concat(leaves, sep, '"', vm.toString(notes[i].commitment), '"');
            labels = string.concat(labels, sep, '"', vm.toString(notes[i].label), '"');
        }
        string memory json = string.concat(
            '{"leaves":', leaves, '],"aspLabels":', labels, '],"leafIndex":', vm.toString(leafIndex),
            ',"value":"', vm.toString(n.value), '","label":"', vm.toString(n.label),
            '","nullifier":"', vm.toString(n.nullifier), '","secret":"', vm.toString(n.secret)
        );
        json = string.concat(
            json, '","withdrawn":"', vm.toString(n.value), '","context":"', vm.toString(wethPool.computeContext(w)),
            '","changeNullifier":"', vm.toString(uint256(keccak256(abi.encode("fork-change", w.data))) % R),
            '","changeSecret":"1","skipChange":true}'
        );
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "test/privacy/scripts/shielded-prover.cjs";
        cmd[2] = "prove";
        cmd[3] = json;
        bytes memory out = vm.ffi(cmd);
        (proof, pub) = abi.decode(out, (uint256[24], uint256[6]));
        assertEq(pub[3], wethPool.currentRoot(), "prover tree != pool tree");
        assertEq(pub[4], wethPool.aspRoot(), "prover ASP tree != pool ASP root");
    }

    /// Real ragequit proof (circuit revision 2) through the same prover script.
    function _proveRagequit(uint256 value, uint256 label, uint256 n, uint256 s, uint256 context)
        internal
        returns (uint256[24] memory proof, uint256[5] memory pub)
    {
        string memory json = string.concat(
            '{"value":"', vm.toString(value), '","label":"', vm.toString(label), '","nullifier":"', vm.toString(n),
            '","secret":"', vm.toString(s), '","context":"', vm.toString(context), '"}'
        );
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "test/privacy/scripts/shielded-prover.cjs";
        cmd[2] = "prove-ragequit";
        cmd[3] = json;
        (proof, pub) = abi.decode(vm.ffi(cmd), (uint256[24], uint256[5]));
    }

    /// Root of a depth-20 Poseidon tree (same zero values as the pool) over `leaves`.
    function _root(uint256[] memory leaves) internal view returns (uint256) {
        uint256[] memory cur = leaves;
        for (uint256 lvl = 0; lvl < 20; lvl++) {
            uint256 len = (cur.length + 1) / 2;
            uint256[] memory next = new uint256[](len == 0 ? 1 : len);
            if (cur.length == 0) {
                next[0] = h2.poseidon([wethPool.zeros(lvl), wethPool.zeros(lvl)]);
            }
            for (uint256 i = 0; i < len; i++) {
                uint256 right = 2 * i + 1 < cur.length ? cur[2 * i + 1] : wethPool.zeros(lvl);
                next[i] = h2.poseidon([cur[2 * i], right]);
            }
            cur = next;
        }
        return cur[0];
    }
}
