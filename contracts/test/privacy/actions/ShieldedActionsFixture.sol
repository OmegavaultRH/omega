// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {DexFixture} from "../../dex/DexFixture.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {ShieldedSwapAdapter} from "../../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter, IERC5564Announcer} from "../../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter, IL2GatewayRouterMinimal} from "../../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {IShieldedPoolRegistry, IShieldedRagequitPool} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {IFeeSink} from "../../../src/privacy/interfaces/IFeeSink.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier
} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {PreimageRagequitVerifier, preimageRagequit} from "../RagequitTestSupport.sol";
import {PoseidonBytecode} from "../../../src/privacy/generated/PoseidonBytecode.sol";
import {MockFeeSink, TestOnlyAcceptAllWithdrawVerifier} from "../PrivacyMocks.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockPoolRegistry, MockWETH9, MockArbSys, MockL2GatewayRouter} from "./ShieldedMocks.sol";

/// Real economics + DEX fee adapter (DexFixture) + privacy pools with an ACCEPT-ALL withdraw verifier, so the pool's
/// context / root / nullifier / transfer logic and the adapters can be exercised with arbitrary data. Proof binding
/// with real proofs is covered by ShieldedActionsProofs.t.sol and the fork test.
abstract contract ShieldedActionsFixture is DexFixture {
    uint256 internal constant VET_BPS = 50;
    IPoseidon1 internal h1;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;
    MockFeeSink internal psink;
    MockPoolRegistry internal preg;
    IWithdrawVerifier internal acceptAll;
    IRagequitVerifier internal rqPreimage; // TEST ONLY (RagequitTestSupport.sol)
    address internal postman = makeAddr("postman");
    address internal prelayer = makeAddr("prelayer");
    address internal funder = makeAddr("funder");

    MockWETH9 internal weth9;
    OmegaPrivacyPool internal poolWeth; // DexFixture's mock WETH (ERC-20)
    OmegaPrivacyPool internal poolUsdc;
    OmegaPrivacyPool internal poolUsdc2;
    OmegaPrivacyPool internal poolEth; // native
    OmegaPrivacyPool internal poolEth2; // native

    ShieldedSwapAdapter internal swapA;
    ShieldedSendAdapter internal sendA;
    ShieldedBridgeAdapter internal bridgeA;
    MockArbSys internal arb;
    MockL2GatewayRouter internal gw;
    address internal l1Usdc = address(0x1111000000000000000000000000000000000aAA); // synthetic L1 token address

    uint256 internal nullifierSeq = 1_000;
    /// Default exit owner for notes created by actions in tests (ShieldedExit).
    address internal exitOwner = makeAddr("exitOwner");
    bytes32 internal constant EXIT_SALT = bytes32("exit-salt");
    bytes32 internal EXIT_C = keccak256(abi.encode(makeAddr("exitOwner"), bytes32("exit-salt")));

    function setUp() public virtual override {
        super.setUp();
        h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        psink = new MockFeeSink();
        preg = new MockPoolRegistry();
        acceptAll = IWithdrawVerifier(address(new TestOnlyAcceptAllWithdrawVerifier()));
        rqPreimage = IRagequitVerifier(address(new PreimageRagequitVerifier(h1, h2, h3)));

        weth9 = new MockWETH9();
        vm.deal(address(weth9), 10_000 ether); // backs the minted router liquidity for unwraps
        vm.prank(admin);
        registry.listAsset(address(weth9), AssetRegistry.TokenClass.StandardERC20, 7);
        _seed(v3router, address(weth9), address(usdc), POOL_FEE, 1_000e18, 3_000_000e6);

        poolWeth = _pool(address(weth), 0.01 ether);
        poolUsdc = _pool(address(usdc), 1e6);
        poolUsdc2 = _pool(address(usdc), 1e6);
        poolEth = _pool(address(0), 0.01 ether);
        poolEth2 = _pool(address(0), 0.01 ether);

        swapA = new ShieldedSwapAdapter(IShieldedPoolRegistry(address(preg)), adapter, address(weth9), IOmegaFeeConfig(address(0)), address(0));
        sendA = new ShieldedSendAdapter(IShieldedPoolRegistry(address(preg)), IERC5564Announcer(address(0)), IOmegaFeeConfig(address(0)), address(0));
        arb = MockArbSys(address(0x64));
        vm.etch(address(0x64), address(new MockArbSys()).code);
        gw = new MockL2GatewayRouter();
        gw.setRoute(l1Usdc, address(usdc));
        bridgeA = new ShieldedBridgeAdapter(IShieldedPoolRegistry(address(preg)), IL2GatewayRouterMinimal(address(gw)), IOmegaFeeConfig(address(0)), address(0));

        _fund(poolWeth, 50 ether);
        _fund(poolUsdc, 100_000e6);
        _fund(poolUsdc2, 1_000e6);
        _fund(poolEth, 50 ether);
        _fund(poolEth2, 1 ether);
    }

    function _pool(address asset, uint256 minDeposit) internal returns (OmegaPrivacyPool p) {
        p = new OmegaPrivacyPool(asset, VET_BPS, IFeeSink(address(psink)), postman, minDeposit, h1, h2, h3, acceptAll, rqPreimage, address(0));
        preg.set(address(p), true);
        vm.prank(postman);
        p.setAspRoot(1, bytes32("asp"));
    }

    uint256 internal preSeq = 1;

    function _fund(OmegaPrivacyPool p, uint256 amount) internal {
        address a = p.ASSET();
        uint256 pre = uint256(keccak256(abi.encode("fund", preSeq++))) % p.SNARK_SCALAR_FIELD();
        if (a == address(0)) {
            vm.deal(funder, amount);
            vm.prank(funder);
            p.deposit{value: amount}(a, amount, pre);
        } else {
            MockERC20(a).mint(funder, amount);
            vm.startPrank(funder);
            MockERC20(a).approve(address(p), amount);
            p.deposit(a, amount, pre);
            vm.stopPrank();
        }
    }

    function _w(address recipient, uint256 relayFee, bytes memory data)
        internal
        view
        returns (PrivacyPoolBase.Withdrawal memory)
    {
        return PrivacyPoolBase.Withdrawal({
            processor: prelayer, recipient: recipient, feeRecipient: prelayer, relayFee: relayFee, data: data
        });
    }

    function _pub(OmegaPrivacyPool p, PrivacyPoolBase.Withdrawal memory w, uint256 value)
        internal
        returns (uint256[6] memory pub)
    {
        pub = [0, ++nullifierSeq, value, p.currentRoot(), p.aspRoot(), p.computeContext(w)];
    }

    function _spend(OmegaPrivacyPool p, PrivacyPoolBase.Withdrawal memory w, uint256 value)
        internal
        returns (uint256[6] memory pub)
    {
        pub = _pub(p, w, value);
        uint256[24] memory proof;
        vm.prank(w.processor);
        p.withdraw(w, proof, pub);
    }

    function _spendExpect(OmegaPrivacyPool p, PrivacyPoolBase.Withdrawal memory w, uint256 value, bytes memory err)
        internal
        returns (uint256[6] memory pub)
    {
        pub = _pub(p, w, value);
        uint256[24] memory proof;
        vm.prank(w.processor);
        vm.expectRevert(err);
        p.withdraw(w, proof, pub);
        assertFalse(p.spentNullifiers(pub[1]), "note spent although the withdrawal reverted");
    }

    function _swapData(address outPool, uint256 minOut, uint64 deadline, uint256 pre)
        internal
        view
        returns (bytes memory)
    {
        return abi.encode(
            ShieldedSwapAdapter.SwapAction({
                router: address(v3router),
                poolFee: POOL_FEE,
                minAmountOut: minOut,
                deadline: deadline,
                outputPool: outPool,
                outputPrecommitment: pre,
                exitCommitment: EXIT_C,
                maxFeeBps: 100
            })
        );
    }

    function _quote(address tokenIn, address tokenOut, uint256 amount) internal view returns (uint256) {
        uint256 fee = amount * FEE_BPS / 10_000;
        return v3router.quoteExactInputSingle(tokenIn, tokenOut, POOL_FEE, amount - fee);
    }

    function _adaptersEmpty() internal view {
        address[3] memory ads = [address(swapA), address(sendA), address(bridgeA)];
        for (uint256 i = 0; i < 3; i++) {
            assertEq(ads[i].balance, 0, "adapter holds ETH");
            assertEq(weth.balanceOf(ads[i]), 0, "adapter holds WETH");
            assertEq(weth9.balanceOf(ads[i]), 0, "adapter holds WETH9");
            assertEq(usdc.balanceOf(ads[i]), 0, "adapter holds USDC");
            assertEq(weth.allowance(ads[i], address(adapter)), 0, "allowance left");
            assertEq(usdc.allowance(ads[i], address(poolUsdc)), 0, "allowance left");
        }
    }

    function _solvent(OmegaPrivacyPool p) internal view {
        address a = p.ASSET();
        uint256 bal = a == address(0) ? address(p).balance : MockERC20(a).balanceOf(address(p));
        assertGe(bal, p.totalNoteValue() + p.accruedFees(), "pool insolvent");
    }

    /// Pool ragequit arguments (TEST-ONLY preimage verifier). Compute before vm.prank / vm.expectRevert.
    function _rqArgs(OmegaPrivacyPool p, address depositor, uint256 value, uint256 label, uint256 n, uint256 s)
        internal
        view
        returns (uint256[24] memory, uint256[5] memory)
    {
        return preimageRagequit(h1, h2, h3, p, depositor, value, label, n, s);
    }

    /// ShieldedExit.exitRagequit arguments: the adapter is the note's depositor.
    function _exitArgs(OmegaPrivacyPool p, address adapter_, uint256 value, uint256 label, uint256 n, uint256 s)
        internal
        view
        returns (uint256[24] memory e, uint256[5] memory pub)
    {
        uint256[24] memory proof;
        (proof, pub) = preimageRagequit(h1, h2, h3, p, adapter_, value, label, n, s);
        e = proof;
    }

    function _pre(string memory tag) internal view returns (uint256) {
        return uint256(keccak256(abi.encode(tag))) % poolEth.SNARK_SCALAR_FIELD();
    }
}
