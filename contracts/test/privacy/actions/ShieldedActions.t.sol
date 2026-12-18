// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {ShieldedActionsFixture} from "./ShieldedActionsFixture.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../../src/privacy/QuantumAuthPrivacyPool.sol";
import {ShieldedActionBase} from "../../../src/privacy/actions/ShieldedActionBase.sol";
import {ShieldedSwapAdapter} from "../../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter} from "../../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter, IL2GatewayRouterMinimal} from "../../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {IShieldedPoolRegistry, IShieldedRagequitPool} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {IFeeSink} from "../../../src/privacy/interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "../../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {IWithdrawPQVerifier} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {TestOnlyAcceptAllWithdrawPQVerifier, TestOnlyMockPQVerifier} from "../PrivacyMocks.sol";
import {FeeOnTransferERC20} from "../../../src/mocks/FeeOnTransferERC20.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockL2Gateway, MockAnnouncer} from "./ShieldedMocks.sol";
import {ShieldedExit} from "../../../src/privacy/actions/ShieldedExit.sol";
import {IERC5564Announcer} from "../../../src/privacy/actions/ShieldedSendAdapter.sol";

contract ShieldedActionsTest is ShieldedActionsFixture {
    // ================================================================== swap

    function test_swap_wethPoolToUsdcPool_feeToCollector_outputNote() public {
        uint256 value = 1 ether;
        uint256 relayFee = 0.001 ether;
        uint256 amount = value - relayFee;
        uint256 minOut = _quote(address(weth), address(usdc), amount) * 99 / 100;
        uint256 pre = _pre("swap-out-1");
        bytes memory data = _swapData(address(poolUsdc), minOut, uint64(block.timestamp + 10 minutes), pre);
        uint256 collectorBefore = weth.balanceOf(address(collector));
        uint256 usdcPoolBefore = usdc.balanceOf(address(poolUsdc));
        uint256 liabBefore = poolUsdc.totalNoteValue();

        _spend(poolWeth, _w(address(swapA), relayFee, data), value);

        uint256 fee = amount * FEE_BPS / 10_000;
        assertEq(weth.balanceOf(address(collector)) - collectorBefore, fee, "Omega swap fee not in FeeCollector");
        // one receipt under the fee adapter's product, nonce 1 of the shielded adapter consumed
        assertTrue(adapter.nonceUsed(address(swapA), 1));
        uint256 out = usdc.balanceOf(address(poolUsdc)) - usdcPoolBefore;
        assertGe(out, minOut);
        assertTrue(poolUsdc.usedPrecommitments(pre), "output note missing");
        assertEq(poolUsdc.totalNoteValue() - liabBefore, out - out * VET_BPS / 10_000);
        assertEq(weth.balanceOf(prelayer), relayFee);
        _adaptersEmpty();
        _solvent(poolWeth);
        _solvent(poolUsdc);
    }

    function test_swap_nativePoolToUsdcPool_wrapsWeth() public {
        uint256 value = 0.5 ether;
        uint256 minOut = _quote(address(weth9), address(usdc), value) * 98 / 100;
        uint256 pre = _pre("swap-native-in");
        _spend(poolEth, _w(address(swapA), 0, _swapData(address(poolUsdc), minOut, uint64(block.timestamp + 5 minutes), pre)), value);
        assertTrue(poolUsdc.usedPrecommitments(pre));
        assertEq(weth9.balanceOf(address(collector)), value * FEE_BPS / 10_000);
        _adaptersEmpty();
        _solvent(poolEth);
    }

    function test_swap_usdcPoolToNativePool_unwrapsWeth() public {
        uint256 value = 1_500e6;
        uint256 minOut = _quote(address(usdc), address(weth9), value) * 98 / 100;
        uint256 pre = _pre("swap-native-out");
        uint256 ethBefore = address(poolEth2).balance;
        _spend(poolUsdc, _w(address(swapA), 0, _swapData(address(poolEth2), minOut, uint64(block.timestamp + 5 minutes), pre)), value);
        assertTrue(poolEth2.usedPrecommitments(pre));
        assertGe(address(poolEth2).balance - ethBefore, minOut);
        _adaptersEmpty();
        _solvent(poolEth2);
    }

    function test_swap_minOutViolated_noteUnspent() public {
        uint256 value = 1 ether;
        uint256 q = _quote(address(weth), address(usdc), value);
        bytes memory data = _swapData(address(poolUsdc), q + 1, uint64(block.timestamp + 10 minutes), _pre("x"));
        _spendExpect(poolWeth, _w(address(swapA), 0, data), value, bytes("Too little received"));
        _adaptersEmpty();
    }

    function test_swap_zeroMinOutRefused() public {
        bytes memory data = _swapData(address(poolUsdc), 0, uint64(block.timestamp + 10 minutes), _pre("x"));
        _spendExpect(poolWeth, _w(address(swapA), 0, data), 1 ether, abi.encodeWithSelector(ShieldedSwapAdapter.NoSlippageProtection.selector));
    }

    function test_swap_deadlinePassedOrTooFar() public {
        uint64 past = uint64(block.timestamp - 1);
        _spendExpect(poolWeth, _w(address(swapA), 0, _swapData(address(poolUsdc), 1, past, _pre("x"))), 1 ether,
            abi.encodeWithSelector(ShieldedSwapAdapter.Expired.selector, past));
        uint64 far = uint64(block.timestamp + 1 hours + 1);
        _spendExpect(poolWeth, _w(address(swapA), 0, _swapData(address(poolUsdc), 1, far, _pre("x"))), 1 ether,
            abi.encodeWithSelector(ShieldedSwapAdapter.DeadlineTooFar.selector, far, block.timestamp + 1 hours));
    }

    function test_swap_unregisteredOutputPoolRefused() public {
        OmegaPrivacyPool rogue = new OmegaPrivacyPool(address(usdc), 0, IFeeSink(address(0)), postman, 1, h1, h2, h3, acceptAll, rqPreimage, address(0));
        bytes memory data = _swapData(address(rogue), 1, uint64(block.timestamp + 1 minutes), _pre("x"));
        _spendExpect(poolWeth, _w(address(swapA), 0, data), 1 ether, abi.encodeWithSelector(ShieldedActionBase.UnknownPool.selector, address(rogue)));
    }

    function test_swap_sameTokenRefused() public {
        OmegaPrivacyPool poolWeth2 = _pool(address(weth), 0.01 ether);
        bytes memory data = _swapData(address(poolWeth2), 1, uint64(block.timestamp + 1 minutes), _pre("x"));
        _spendExpect(poolWeth, _w(address(swapA), 0, data), 1 ether, abi.encodeWithSelector(ShieldedSwapAdapter.SameToken.selector));
    }

    function test_swap_routerNotAllowlistedRefused() public {
        bytes memory data = abi.encode(
            ShieldedSwapAdapter.SwapAction(makeAddr("rogueRouter"), POOL_FEE, 1, uint64(block.timestamp + 60), address(poolUsdc), _pre("x"), EXIT_C, 100)
        );
        _spendExpect(poolWeth, _w(address(swapA), 0, data), 1 ether,
            abi.encodeWithSelector(OmegaSwapFeeAdapter.RouterNotEnabled.selector, makeAddr("rogueRouter")));
    }

    function test_swap_feeCollectorPausedStopsShieldedSwaps() public {
        vm.prank(pauser);
        collector.pause();
        bytes memory data = _swapData(address(poolUsdc), 1, uint64(block.timestamp + 60), _pre("x"));
        _spendExpect(poolWeth, _w(address(swapA), 0, data), 1 ether, abi.encodeWithSelector(FeeCollector.IntakeIsPaused.selector));
    }

    /// Fee-on-transfer output token: listed (wrongly) as standard and with router liquidity. The fee adapter's
    /// delivery check, or else the output pool's own FoT check, makes the whole spend revert.
    function test_swap_feeOnTransferOutputRejected() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        vm.prank(admin);
        registry.listAsset(address(fot), AssetRegistry.TokenClass.StandardERC20, 7);
        _seed(v3router, address(weth), address(fot), POOL_FEE, 1_000e18, 1_000e18);
        OmegaPrivacyPool fotPool = _pool(address(fot), 1);
        bytes memory data = _swapData(address(fotPool), 1, uint64(block.timestamp + 60), _pre("x"));
        uint256[6] memory pub = _pub(poolWeth, _w(address(swapA), 0, data), 1 ether);
        uint256[24] memory proof;
        vm.prank(prelayer);
        vm.expectRevert();
        poolWeth.withdraw(_w(address(swapA), 0, data), proof, pub);
        assertFalse(poolWeth.spentNullifiers(pub[1]));
        _adaptersEmpty();
    }

    function test_swap_zeroAmountAfterRelayFeeRefused() public {
        bytes memory data = _swapData(address(poolUsdc), 1, uint64(block.timestamp + 60), _pre("x"));
        _spendExpect(poolWeth, _w(address(swapA), 1 ether, data), 1 ether, abi.encodeWithSelector(ShieldedActionBase.ZeroAmount.selector));
    }

    function test_swap_precommitmentReuseRevertsWholeSpend() public {
        uint256 pre = _pre("reused");
        uint256 minOut = _quote(address(weth), address(usdc), 0.1 ether) * 9 / 10;
        _spend(poolWeth, _w(address(swapA), 0, _swapData(address(poolUsdc), minOut, uint64(block.timestamp + 60), pre)), 0.1 ether);
        _spendExpect(poolWeth, _w(address(swapA), 0, _swapData(address(poolUsdc), minOut, uint64(block.timestamp + 60), pre)), 0.1 ether,
            abi.encodeWithSelector(PrivacyPoolBase.PrecommitmentReused.selector));
    }

    // ================================================================== exit path (ShieldedExit)

    function _swapDataN(address outPool, uint256 minOut, uint256 pre, bytes32 exitC) internal view returns (bytes memory) {
        return abi.encode(
            ShieldedSwapAdapter.SwapAction(address(v3router), POOL_FEE, minOut, uint64(block.timestamp + 60), outPool, pre, exitC, 100)
        );
    }

    /// Output note of a shielded swap; the output pool's ASP never approves it: the exit owner ragequits in full.
    function test_exit_swapOutputNote_aspNeverApproves() public {
        OmegaPrivacyPool outPool = _pool(address(usdc), 1e6);
        vm.prank(postman);
        outPool.setAspRoot(777, "never-includes-this-label"); // an ASP root that does not contain the new label
        (uint256 n, uint256 sec) = (11, 22);
        uint256 pre = h2.poseidon([n, sec]);
        uint256 before = usdc.balanceOf(address(outPool));
        _spend(poolWeth, _w(address(swapA), 0, _swapDataN(address(outPool), 1, pre, EXIT_C)), 0.2 ether);
        uint256 out = usdc.balanceOf(address(outPool)) - before;
        uint256 value = out - out * VET_BPS / 10_000;
        uint256 label = uint256(keccak256(abi.encodePacked(outPool.SCOPE(), uint256(1)))) % outPool.SNARK_SCALAR_FIELD();

        (uint256[24] memory ep, uint256[5] memory epub) =
            _exitArgs(outPool, address(swapA), value, label, n, sec);
        vm.prank(makeAddr("stranger2"));
        vm.expectRevert(ShieldedExit.NotExitOwner.selector);
        swapA.exitRagequit(address(outPool), ep, epub, EXIT_SALT);

        vm.prank(exitOwner);
        swapA.exitRagequit(address(outPool), ep, epub, EXIT_SALT);
        assertEq(usdc.balanceOf(exitOwner), value);
        _adaptersEmpty();
        _solvent(outPool);
    }

    function test_exit_zeroCommitmentRefused() public {
        _spendExpect(poolWeth, _w(address(swapA), 0, _swapDataN(address(poolUsdc), 1, _pre("z"), bytes32(0))), 0.1 ether,
            abi.encodeWithSelector(ShieldedExit.NoExitCommitment.selector));
        _spendExpect(poolEth, _w(address(sendA), 0, sendA.encodeNote(address(poolEth2), _pre("z"), bytes32(0), 100)), 0.1 ether,
            abi.encodeWithSelector(ShieldedExit.NoExitCommitment.selector));
        // stealth mode must not carry one (no note is created)
        bytes memory epk = abi.encodePacked(bytes1(0x02), bytes32(uint256(3)));
        _spendExpect(poolEth, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(2, address(0), 0, makeAddr("s9"), epk, 1, EXIT_C, 100))), 0.1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
    }

    /// The exit owner cannot use the exit to take a note the adapter did not record for it.
    function test_exit_onlyRecordedLabel() public {
        (uint256 n, uint256 sec) = (5, 6);
        _spend(poolEth, _w(address(sendA), 0, sendA.encodeNote(address(poolEth2), h2.poseidon([n, sec]), EXIT_C, 100)), 0.5 ether);
        uint256 label = uint256(keccak256(abi.encodePacked(poolEth2.SCOPE(), poolEth2.depositNonce()))) % poolEth2.SNARK_SCALAR_FIELD();
        (uint256[24] memory ep, uint256[5] memory epub) =
            _exitArgs(poolEth2, address(sendA), 1, label + 1, n, sec);
        vm.prank(exitOwner);
        vm.expectRevert(ShieldedExit.NoExitCommitment.selector);
        sendA.exitRagequit(address(poolEth2), ep, epub, EXIT_SALT);
        // wrong value: the pool's own check rejects it and the exit stays available
        (ep, epub) = _exitArgs(poolEth2, address(sendA), 1, label, n, sec);
        vm.prank(exitOwner);
        vm.expectRevert(PrivacyPoolBase.UnknownCommitment.selector);
        sendA.exitRagequit(address(poolEth2), ep, epub, EXIT_SALT);
        uint256 value = 0.5 ether - 0.5 ether * VET_BPS / 10_000;
        (ep, epub) = _exitArgs(poolEth2, address(sendA), value, label, n, sec);
        vm.prank(exitOwner);
        sendA.exitRagequit(address(poolEth2), ep, epub, EXIT_SALT);
        assertEq(exitOwner.balance, value);
        _adaptersEmpty();
    }

    /// QuantumAuth target pool: the exit owner forwards an ML-DSA authorization for ragequit BY THE ADAPTER.
    function test_exit_quantumAuthPool() public {
        TestOnlyMockPQVerifier pqv = new TestOnlyMockPQVerifier();
        QuantumAuthPrivacyPool q = new QuantumAuthPrivacyPool(
            address(0), VET_BPS, IFeeSink(address(psink)), postman, 0.01 ether, h1, h2, h3,
            IWithdrawPQVerifier(address(new TestOnlyAcceptAllWithdrawPQVerifier())), IPoolPQVerifier(address(pqv))
        , address(0));
        preg.set(address(q), true);
        _pqExit(q, pqv);
    }

    function _pqExit(QuantumAuthPrivacyPool q, TestOnlyMockPQVerifier pqv) internal {
        bytes memory pk = "TEST-ONLY-PQ-EXIT-KEY";
        _spend(poolEth, _w(address(sendA), 0, sendA.encodeNote(address(q), h3.poseidon([uint256(77), 88, q.authKeyHashOf(pk)]), EXIT_C, 100)), 1 ether);
        uint256 value = 1 ether - 1 ether * VET_BPS / 10_000;
        uint256 label = uint256(keccak256(abi.encodePacked(q.SCOPE(), uint256(1)))) % q.SNARK_SCALAR_FIELD();
        bytes memory sig = pqv.sign(pk, q.ragequitAuthMessage(value, label, h1.poseidon([uint256(77)]), address(sendA)));
        vm.prank(exitOwner);
        sendA.exitRagequitPQ(address(q), value, label, 77, 88, pk, sig, EXIT_SALT);
        assertEq(exitOwner.balance, value);
        _adaptersEmpty();
    }

    // ================================================================== send

    function test_send_erc20ToAnotherPool() public {
        uint256 pre = _pre("bob-receive-code");
        bytes memory data = sendA.encodeNote(address(poolUsdc2), pre, EXIT_C, 100);
        uint256 before = usdc.balanceOf(address(poolUsdc2));
        _spend(poolUsdc, _w(address(sendA), 1e6, data), 500e6);
        assertEq(usdc.balanceOf(address(poolUsdc2)) - before, 499e6);
        assertTrue(poolUsdc2.usedPrecommitments(pre));
        _adaptersEmpty();
        _solvent(poolUsdc);
        _solvent(poolUsdc2);
    }

    function test_send_wrongAssetPoolRefused() public {
        bytes memory data = sendA.encodeNote(address(poolWeth), _pre("x"), EXIT_C, 100);
        _spendExpect(poolUsdc, _w(address(sendA), 0, data), 10e6,
            abi.encodeWithSelector(ShieldedActionBase.WrongAsset.selector, address(weth), address(usdc)));
    }

    function test_send_belowTargetMinimumReverts() public {
        bytes memory data = sendA.encodeNote(address(poolEth2), _pre("x"), EXIT_C, 100);
        _spendExpect(poolEth, _w(address(sendA), 0, data), 0.001 ether, abi.encodeWithSelector(PrivacyPoolBase.BelowMinimumDeposit.selector));
    }

    function test_send_stealthChecks() public {
        bytes memory epk = abi.encodePacked(bytes1(0x03), bytes32(uint256(7)));
        // stealth address with code
        _spendExpect(poolEth, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(2, address(0), 0, address(usdc), epk, 1, bytes32(0), 100))), 0.1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        // malformed ephemeral key
        _spendExpect(poolEth, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(2, address(0), 0, makeAddr("s"), hex"0400", 1, bytes32(0), 100))), 0.1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        // mixed modes
        _spendExpect(poolEth, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(2, address(poolEth2), 0, makeAddr("s"), epk, 1, bytes32(0), 100))), 0.1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        _spendExpect(poolEth, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(1, address(poolEth2), 5, makeAddr("s"), "", 0, EXIT_C, 100))), 0.1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        _spendExpect(poolEth, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(9, address(0), 0, address(0), "", 0, bytes32(0), 100))), 0.1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        // ERC-20 stealth payout works and announces token + amount
        address s = makeAddr("stealth");
        _spend(poolUsdc, _w(address(sendA), 0, abi.encode(ShieldedSendAdapter.SendAction(2, address(0), 0, s, epk, 9, bytes32(0), 100))), 42e6);
        assertEq(usdc.balanceOf(s), 42e6);
        _adaptersEmpty();
    }

    function test_send_stealthViaErc5564Announcer() public {
        MockAnnouncer ann = new MockAnnouncer();
        ShieldedSendAdapter withAnn = new ShieldedSendAdapter(IShieldedPoolRegistry(address(preg)), IERC5564Announcer(address(ann)), IOmegaFeeConfig(address(0)), address(0));
        address s = makeAddr("stealth2");
        bytes memory epk = abi.encodePacked(bytes1(0x02), bytes32(uint256(11)));
        vm.expectEmit(address(ann));
        emit MockAnnouncer.Announcement(1, s, address(withAnn), epk, abi.encodePacked(bytes1(0x07), bytes4(0xa9059cbb), address(usdc), uint256(5e6)));
        _spend(poolUsdc, _w(address(withAnn), 0, withAnn.encodeStealth(s, epk, 7, 100)), 5e6);
        assertEq(usdc.balanceOf(s), 5e6);
        assertEq(usdc.balanceOf(address(withAnn)), 0);
    }

    function test_send_garbageDataReverts() public {
        _spendExpect(poolEth, _w(address(sendA), 0, hex"01"), 0.1 ether, "");
    }

    // ================================================================== bridge

    function test_bridge_ethViaArbSys() public {
        address l1 = makeAddr("l1Recipient");
        _spend(poolEth, _w(address(bridgeA), 0.001 ether, bridgeA.encode(l1, address(0), 100)), 1 ether);
        assertEq(arb.count(), 1);
        (address dest, uint256 v) = arb.calls(0);
        assertEq(dest, l1);
        assertEq(v, 0.999 ether);
        _adaptersEmpty();
        _solvent(poolEth);
    }

    function test_bridge_erc20ViaGatewayRouter() public {
        address l1 = makeAddr("l1Recipient");
        _spend(poolUsdc, _w(address(bridgeA), 0, bridgeA.encode(l1, l1Usdc, 100)), 250e6);
        MockL2Gateway g = gw.gateway();
        assertEq(g.lastTo(), l1);
        assertEq(g.lastAmount(), 250e6);
        assertEq(usdc.allowance(address(bridgeA), address(g)), 0);
        _adaptersEmpty();
    }

    function test_bridge_tokenRouteMismatchRefused() public {
        address l1Weth = makeAddr("l1Weth");
        gw.setRoute(l1Weth, address(weth));
        _spendExpect(poolUsdc, _w(address(bridgeA), 0, bridgeA.encode(makeAddr("l1"), l1Weth, 100)), 1e6,
            abi.encodeWithSelector(ShieldedBridgeAdapter.TokenRouteMismatch.selector, l1Weth, address(weth), address(usdc)));
    }

    function test_bridge_gatewayShortPullRefused() public {
        gw.gateway().setShortfall(1);
        _spendExpect(poolUsdc, _w(address(bridgeA), 0, bridgeA.encode(makeAddr("l1"), l1Usdc, 100)), 10e6,
            abi.encodeWithSelector(ShieldedActionBase.RetainedFunds.selector, address(usdc), 0, 1));
    }

    function test_bridge_badParamsRefused() public {
        _spendExpect(poolEth, _w(address(bridgeA), 0, bridgeA.encode(address(0), address(0), 100)), 1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        _spendExpect(poolEth, _w(address(bridgeA), 0, bridgeA.encode(makeAddr("l1"), l1Usdc, 100)), 1 ether,
            abi.encodeWithSelector(ShieldedActionBase.InvalidAction.selector));
        ShieldedBridgeAdapter ethOnly =
            new ShieldedBridgeAdapter(IShieldedPoolRegistry(address(preg)), IL2GatewayRouterMinimal(address(0)), IOmegaFeeConfig(address(0)), address(0));
        _spendExpect(poolUsdc, _w(address(ethOnly), 0, ethOnly.encode(makeAddr("l1"), l1Usdc, 100)), 1e6,
            abi.encodeWithSelector(ShieldedBridgeAdapter.Erc20BridgeDisabled.selector));
    }

    // ================================================================== binding (accept-all verifier: context only)

    /// Any single-byte change of the action data, after the proof's context was fixed, is refused.
    function testFuzz_anyDataByteFlipBreaksContext(uint256 idx, uint8 x) public {
        bytes memory data = _swapData(address(poolUsdc), 123, uint64(block.timestamp + 60), _pre("fuzz"));
        PrivacyPoolBase.Withdrawal memory w = _w(address(swapA), 0, data);
        uint256[6] memory pub = _pub(poolWeth, w, 1 ether);
        idx = bound(idx, 0, data.length - 1);
        x = uint8(bound(x, 1, 255));
        bytes memory t = bytes.concat(data);
        t[idx] = bytes1(uint8(t[idx]) ^ x);
        uint256[24] memory proof;
        vm.prank(prelayer);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        poolWeth.withdraw(_w(address(swapA), 0, t), proof, pub);
    }

    function test_contextDomainIsV1AndCoversData() public view {
        assertEq(poolWeth.CONTEXT_DOMAIN(), keccak256("OMEGA_PRIVACY_POOL_WITHDRAW_V1"));
        PrivacyPoolBase.Withdrawal memory a = _w(address(swapA), 0, hex"01");
        PrivacyPoolBase.Withdrawal memory b = _w(address(swapA), 0, hex"02");
        assertTrue(poolWeth.computeContext(a) != poolWeth.computeContext(b));
        assertLt(poolWeth.computeContext(a), poolWeth.SNARK_SCALAR_FIELD());
    }

    // ================================================================== QuantumAuth pool: PQ signature covers data

    function test_quantumAuth_pqSignatureCoversActionData() public {
        TestOnlyMockPQVerifier pqv = new TestOnlyMockPQVerifier();
        QuantumAuthPrivacyPool q = new QuantumAuthPrivacyPool(
            address(0), VET_BPS, IFeeSink(address(psink)), postman, 0.01 ether, h1, h2, h3,
            IWithdrawPQVerifier(address(new TestOnlyAcceptAllWithdrawPQVerifier())), IPoolPQVerifier(address(pqv))
        , address(0));
        preg.set(address(q), true);
        vm.prank(postman);
        q.setAspRoot(1, 0);
        vm.deal(funder, 2 ether);
        vm.prank(funder);
        q.deposit{value: 2 ether}(address(0), 2 ether, 99);

        bytes memory pk = "TEST-ONLY-PQ-KEY";
        uint256 pre = _pre("pq-send");
        PrivacyPoolBase.Withdrawal memory w = _w(address(sendA), 0, sendA.encodeNote(address(poolEth2), pre, EXIT_C, 100));
        uint256[7] memory pub = [0, 4242, 1 ether, q.currentRoot(), q.aspRoot(), q.computeContext(w), q.authKeyHashOf(pk)];
        bytes memory sig = pqv.sign(pk, q.withdrawAuthMessage(pub));
        uint256[24] memory proof;

        // relayer swaps the data and recomputes the context: the PQ signature (over pub incl. context) fails
        PrivacyPoolBase.Withdrawal memory t = _w(address(sendA), 0, sendA.encodeNote(address(poolEth2), pre + 1, EXIT_C, 100));
        uint256[7] memory tp = [pub[0], pub[1], pub[2], pub[3], pub[4], q.computeContext(t), pub[6]];
        vm.prank(prelayer);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        q.withdraw(t, proof, tp, pk, sig);
        // with the original context it is a ContextMismatch
        vm.prank(prelayer);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        q.withdraw(t, proof, pub, pk, sig);

        vm.prank(prelayer);
        q.withdraw(w, proof, pub, pk, sig);
        assertTrue(poolEth2.usedPrecommitments(pre));
        _adaptersEmpty();
    }

    // ================================================================== inbound: Ethereum → pool via retryable

    /// A retryable ticket created on Ethereum executes on L2 with msg.sender = the L1 sender's alias
    /// (L1 address + 0x1111000000000000000000000000000000001111) when the L1 sender is a contract, or the L1 EOA
    /// itself. Its call is a plain `deposit{value: l2CallValue}`: the depositor recorded on-chain is that sender, who
    /// can later ragequit through another retryable (contract) or directly (EOA).
    function test_inbound_retryableDepositFromAliasedL1Sender_thenRagequit() public {
        address l1Contract = address(0xc0Ffee00000000000000000000000000000000c0);
        address aliased;
        unchecked {
            aliased = address(uint160(l1Contract) + uint160(0x1111000000000000000000000000000000001111));
        }
        uint256 nullifier = 31337;
        uint256 secret = 4663;
        uint256 pre = h2.poseidon([nullifier, secret]);
        vm.deal(aliased, 1 ether); // l2CallValue credited by the retryable
        vm.prank(aliased);
        poolEth2.deposit{value: 1 ether}(address(0), 1 ether, pre);
        uint256 label = uint256(keccak256(abi.encodePacked(poolEth2.SCOPE(), poolEth2.depositNonce()))) % poolEth2.SNARK_SCALAR_FIELD();
        assertEq(poolEth2.depositors(label), aliased);

        // a second retryable from the same L1 contract can ragequit; nobody else can
        uint256 value = 1 ether - 1 ether * VET_BPS / 10_000;
        (uint256[24] memory rq, uint256[5] memory rqPub) =
            _rqArgs(poolEth2, aliased, value, label, nullifier, secret);
        vm.prank(l1Contract); // the UNaliased address on L2 is not the depositor
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        poolEth2.ragequit(rq, rqPub);
        vm.prank(aliased);
        poolEth2.ragequit(rq, rqPub);
        assertEq(aliased.balance, value);
    }

    /// If the retryable's deposit reverts (reused precommitment, below minimum, deposits closed), the ticket is not
    /// lost: it stays redeemable for the retryable lifetime (7 days on 4663), then l2CallValue goes to the
    /// callValueRefundAddress. Here: the call simply reverts and the sender keeps the value.
    function test_inbound_failedRetryableDepositRevertsCleanly() public {
        address aliased = makeAddr("aliasedL1");
        vm.deal(aliased, 1 ether);
        vm.prank(aliased);
        vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        poolEth2.deposit{value: 0.001 ether}(address(0), 0.001 ether, 5);
        assertEq(aliased.balance, 1 ether);
    }
}
