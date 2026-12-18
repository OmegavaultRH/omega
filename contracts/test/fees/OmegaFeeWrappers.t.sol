// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {FeeWrappersFixture} from "./FeeWrappersFixture.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaFeeWrapperBase} from "../../src/fees/OmegaFeeWrapperBase.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";
import {IAcrossSpokePoolV3, IL2GatewayRouterOut, IERC5564AnnouncerMin} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {ReentrantERC20} from "../../src/mocks/ReentrantERC20.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {RogueFeeConfig, ReentrantReceiver, MockL1Gateway, MockSpokePool, MockInbox} from "./FeeWrapperMocks.sol";

/// Unit + fuzz tests of every Omega fee wrapper (docs/economics/fees.md §8, red team FEE-16..FEE-30).
contract OmegaFeeWrappersTest is FeeWrappersFixture {
    bytes32 internal constant ANNOUNCEMENT_TOPIC = keccak256("Announcement(uint256,address,address,bytes,bytes)");

    // ================================================================== Across

    function _acrossParams(address token, uint256 amount) internal returns (OmegaAcrossFeeWrapper.AcrossDeposit memory) {
        return OmegaAcrossFeeWrapper.AcrossDeposit({
            recipient: dest,
            inputToken: token,
            outputToken: makeAddr("outToken"),
            inputAmount: amount,
            outputAmount: amount * 99 / 100,
            destinationChainId: 1,
            exclusiveRelayer: address(0),
            quoteTimestamp: uint32(block.timestamp),
            fillDeadline: uint32(block.timestamp + 6 hours),
            exclusivityDeadline: 0
        });
    }

    function test_across_erc20_feeToSink_userIsDepositor() public {
        uint256 amt = 1_000e6;
        uint256 u0 = usdc.balanceOf(user);
        vm.prank(user);
        uint256 net = across.deposit(_acrossParams(address(usdc), amt), 10, _dl());
        assertEq(net, amt - amt / 1000, "0.10% fee");
        assertEq(usdc.balanceOf(address(bridgeSink)), amt / 1000, "fee in bridge sink");
        assertEq(usdc.balanceOf(address(spoke)), net, "spoke pulled net");
        assertEq(u0 - usdc.balanceOf(user), amt, "user paid exactly gross");
        MockSpokePool.Dep memory dp = spoke.lastDep();
        assertEq(dp.depositor, user, "refunds go to the user, not the wrapper");
        assertEq(dp.recipient, dest);
        assertEq(dp.inputAmount, net);
        assertEq(dp.value, 0);
        assertEq(dp.caller, address(across));
        assertEq(usdc.balanceOf(address(across)), 0, "nothing left");
        assertEq(usdc.allowance(address(across), address(spoke)), 0, "allowance reset");
    }

    function test_across_native() public {
        vm.prank(user);
        uint256 net = across.deposit{value: 2 ether}(_acrossParams(address(wn), 2 ether), 10, _dl());
        assertEq(net, 2 ether - 0.002 ether);
        assertEq(address(bridgeSink).balance, 0.002 ether);
        MockSpokePool.Dep memory dp = spoke.lastDep();
        assertEq(dp.depositor, user);
        assertEq(dp.inputAmount, net);
        assertEq(dp.value, net);
        assertEq(address(across).balance, 0);
    }

    function test_across_nativeWrongTokenOrValueReverts() public {
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaAcrossFeeWrapper.WrongInputToken.selector, address(usdc)));
        across.deposit{value: 1 ether}(_acrossParams(address(usdc), 1 ether), 10, _dl());
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, 2 ether, 1 ether));
        across.deposit{value: 1 ether}(_acrossParams(address(wn), 2 ether), 10, _dl());
        vm.stopPrank();
    }

    function test_across_feeAboveSignedReverts() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, 10, 9));
        across.deposit(_acrossParams(address(usdc), 1e6), 9, _dl());
    }

    function test_across_queuedIncreaseCannotBindSignedMax() public {
        vm.prank(feeOwner);
        cfg.setFee(P_ACROSS, 40); // queued: the signed 10 still works during the timelock
        vm.prank(user);
        across.deposit(_acrossParams(address(usdc), 1e6), 10, _dl());
        vm.warp(block.timestamp + cfg.timelock());
        cfg.applyFee(P_ACROSS);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, 40, 10));
        across.deposit(_acrossParams(address(usdc), 1e6), 10, _dl());
    }

    function test_across_deadline() public {
        uint64 d = uint64(block.timestamp);
        vm.warp(block.timestamp + 1);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.Expired.selector, d));
        across.deposit(_acrossParams(address(usdc), 1e6), 10, d);
    }

    function test_across_spokePullsLess_reverts() public {
        spoke.setShortPull(1);
        vm.prank(user);
        vm.expectRevert(); // RetainedFunds (or allowance left): never a leftover
        across.deposit(_acrossParams(address(usdc), 1e6), 10, _dl());
    }

    function test_across_zeroAll_noFee() public {
        vm.prank(feeGuardian);
        cfg.zeroAll();
        vm.prank(user);
        uint256 net = across.deposit(_acrossParams(address(usdc), 1e6), 10, _dl());
        assertEq(net, 1e6);
        assertEq(usdc.balanceOf(address(bridgeSink)), 0);
    }

    function test_across_feeOnTransferToken() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100); // 1 % burned per transfer
        fot.mint(user, 1e24);
        vm.prank(user);
        fot.approve(address(across), type(uint256).max);
        vm.prank(user);
        uint256 net = across.deposit(_acrossParams(address(fot), 1e18), 10, _dl());
        uint256 received = 1e18 * 99 / 100;
        assertEq(net, received - received / 1000, "fee on what actually arrived");
        assertEq(fot.balanceOf(address(across)), 0);
    }

    function test_across_rogueConfigAboveCeilingReverts() public {
        RogueFeeConfig rc = new RogueFeeConfig();
        rc.set(101);
        OmegaAcrossFeeWrapper w = new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(rc)), address(bridgeSink), IAcrossSpokePoolV3(address(spoke)));
        vm.startPrank(user);
        usdc.approve(address(w), 1e6);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveCeiling.selector, 101));
        w.deposit(_acrossParams(address(usdc), 1e6), 100, _dl());
        vm.stopPrank();
    }

    function test_across_rejectsStrayEth() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(across).call{value: 1}("");
        assertFalse(ok);
    }

    function test_constructors_rejectMissingCode() public {
        IOmegaFeeConfig c = IOmegaFeeConfig(address(cfg));
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaAcrossFeeWrapper(c, makeAddr("eoaSink"), IAcrossSpokePoolV3(address(spoke)));
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaAcrossFeeWrapper(IOmegaFeeConfig(makeAddr("eoa")), address(bridgeSink), IAcrossSpokePoolV3(address(spoke)));
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaCanonicalWithdrawFeeWrapper(c, address(bridgeSink), IL2GatewayRouterOut(makeAddr("noCode")));
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaTransferFeeRouter(c, address(paySink), IERC5564AnnouncerMin(makeAddr("noCode")));
    }

    function testFuzz_across_conservation(uint96 amount, uint16 bps, bool native) public {
        bps = uint16(bound(bps, 0, 100));
        amount = uint96(bound(amount, 1e4, 1e27));
        if (bps > 10) _raise(P_ACROSS, bps);
        else if (bps < 10) {
            vm.prank(feeOwner);
            cfg.setFee(P_ACROSS, bps);
        }
        uint256 fee = uint256(amount) * bps / 10_000;
        if (native) {
            vm.deal(user, amount);
            uint256 s0 = address(bridgeSink).balance;
            vm.prank(user);
            uint256 net = across.deposit{value: amount}(_acrossParams(address(wn), amount), bps, _dl());
            assertEq(net, amount - fee);
            assertEq(address(bridgeSink).balance - s0, fee);
            assertEq(address(spoke).balance, net);
            assertEq(address(across).balance, 0);
        } else {
            uint256 s0 = usdc.balanceOf(address(bridgeSink));
            vm.prank(user);
            uint256 net = across.deposit(_acrossParams(address(usdc), amount), bps, _dl());
            assertEq(net + fee, amount);
            assertEq(usdc.balanceOf(address(bridgeSink)) - s0, fee);
            assertEq(usdc.balanceOf(address(across)), 0);
            assertEq(usdc.allowance(address(across), address(spoke)), 0);
        }
    }

    // ================================================================== official bridge, child chain → Ethereum

    function test_withdrawEth_destinationIsUserChoice() public {
        address l1 = makeAddr("l1Recipient");
        vm.prank(user);
        uint256 net = cw.withdrawEth{value: 1 ether}(l1, 10, _dl());
        assertEq(net, 0.999 ether);
        assertEq(arb.lastDestination(), l1, "L2ToL1 destination = user's L1 address (pays the claim)");
        assertEq(arb.lastValue(), net);
        assertEq(arb.lastCaller(), address(cw));
        assertEq(address(bridgeSink).balance, 0.001 ether);
        assertEq(address(cw).balance, 0);
    }

    function test_withdrawErc20_burnsNetToRecipient() public {
        address l1 = makeAddr("l1Recipient");
        vm.prank(user);
        uint256 net = cw.withdrawErc20(l1tok, 5e18, l1, 10, _dl());
        assertEq(net, 5e18 - 5e15);
        assertEq(l2r.gateway().lastTo(), l1);
        assertEq(l2r.gateway().lastAmount(), net);
        assertEq(l2r.gateway().lastFrom(), address(cw));
        assertEq(l2tok.balanceOf(address(bridgeSink)), 5e15);
        assertEq(l2tok.balanceOf(address(cw)), 0);
        assertEq(l2tok.allowance(address(cw), address(l2r.gateway())), 0);
    }

    function test_withdrawErc20_unknownRouteAndDisabled() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaCanonicalWithdrawFeeWrapper.UnknownTokenRoute.selector, makeAddr("x"), address(0)));
        cw.withdrawErc20(makeAddr("x"), 1, user, 10, _dl());
        OmegaCanonicalWithdrawFeeWrapper ethOnly =
            new OmegaCanonicalWithdrawFeeWrapper(IOmegaFeeConfig(address(cfg)), address(bridgeSink), IL2GatewayRouterOut(address(0)));
        vm.expectRevert(OmegaCanonicalWithdrawFeeWrapper.Erc20Disabled.selector);
        ethOnly.withdrawErc20(l1tok, 1, user, 10, _dl());
    }

    function test_withdraw_signedMaxAndDeadline() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, 10, 0));
        cw.withdrawEth{value: 1 ether}(user, 0, _dl());
        vm.warp(block.timestamp + 1 days);
        vm.prank(user);
        vm.expectRevert();
        cw.withdrawEth{value: 1 ether}(user, 10, uint64(block.timestamp - 1));
    }

    // ================================================================== official bridge, Ethereum → child chain

    function _gas() internal pure returns (OmegaL1BridgeFeeWrapper.RetryableGas memory) {
        return OmegaL1BridgeFeeWrapper.RetryableGas({maxSubmissionCost: 1e13, gasLimit: 100_000, maxFeePerGas: 1e8});
    }

    function test_l1_depositEth_ticketNamesUserEverywhere() public {
        address l2 = makeAddr("l2Recipient");
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.prank(user);
        l1w.depositEth{value: 1 ether + gv}(l2, 1 ether, g, 10, _dl());
        MockInbox.Ticket memory t = inbox.lastTicket();
        assertEq(t.to, l2);
        assertEq(t.l2CallValue, 0.999 ether, "net to the user");
        assertEq(t.excessFeeRefundAddress, l2, "excess gas refund to the user's L2 address (not aliased)");
        assertEq(t.callValueRefundAddress, l2, "expiry refund to the user's L2 address (not aliased)");
        assertEq(t.gasLimit, g.gasLimit);
        assertEq(t.maxFeePerGas, g.maxFeePerGas);
        assertEq(t.value, 0.999 ether + gv, "exactly funded");
        assertEq(t.sender, address(l1w));
        assertEq(address(fwd).balance, 0.001 ether, "fee in the Ethereum forwarder");
        assertEq(address(l1w).balance, 0);
    }

    function test_l1_depositEth_valueAndGasChecks() public {
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, 1 ether + gv, 1 ether));
        l1w.depositEth{value: 1 ether}(user, 1 ether, g, 10, _dl());
        g.gasLimit = 1;
        vm.expectRevert(OmegaL1BridgeFeeWrapper.BadRetryableGas.selector);
        l1w.depositEth{value: 2 ether}(user, 1 ether, g, 10, _dl());
        g.gasLimit = 100_000;
        g.maxFeePerGas = 1;
        vm.expectRevert(OmegaL1BridgeFeeWrapper.BadRetryableGas.selector);
        l1w.depositEth{value: 2 ether}(user, 1 ether, g, 10, _dl());
        vm.stopPrank();
    }

    function test_l1_depositErc20_standardGatewayOnly() public {
        address l2 = makeAddr("l2Recipient");
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.prank(user);
        uint256 net = l1w.depositErc20{value: gv}(address(usdc), 1_000e6, l2, g, 10, _dl());
        MockL1Gateway std = l1r.standard();
        assertEq(net, 999e6);
        assertEq(std.lastTo(), l2, "L2 mint goes to the user");
        assertEq(std.lastAmount(), net);
        assertEq(usdc.balanceOf(address(fwd)), 1e6);
        assertEq(usdc.balanceOf(address(l1w)), 0);
        assertEq(usdc.allowance(address(l1w), address(std)), 0);
        assertEq(address(l1w).balance, 0);

        l1r.setCustom(address(usdc), true);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaL1BridgeFeeWrapper.GatewayNotSupported.selector, address(usdc), address(l1r.custom())));
        l1w.depositErc20{value: gv}(address(usdc), 1_000e6, l2, g, 10, _dl());
    }

    function test_l1_forwarder_flushesOnlyToL2Sink() public {
        // fees arrive
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.prank(user);
        l1w.depositEth{value: 10 ether + gv}(user, 10 ether, g, 10, _dl());
        vm.prank(user);
        l1w.depositErc20{value: gv}(address(usdc), 1_000e6, user, g, 10, _dl());

        address flusher = makeAddr("anyone");
        vm.deal(flusher, 1 ether);
        vm.prank(flusher);
        fwd.flushEth{value: gv}(g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas);
        MockInbox.Ticket memory t = inbox.lastTicket();
        address l2s = fwd.L2_FEE_SINK();
        assertEq(t.to, l2s);
        assertEq(t.l2CallValue, 0.01 ether);
        assertEq(t.excessFeeRefundAddress, l2s);
        assertEq(t.callValueRefundAddress, l2s);
        assertEq(address(fwd).balance, 0);

        vm.prank(flusher);
        fwd.flushToken{value: gv}(address(usdc), g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas);
        assertEq(l1r.standard().lastTo(), l2s);
        assertEq(usdc.balanceOf(address(fwd)), 0);
        assertEq(usdc.allowance(address(fwd), address(l1r.standard())), 0);

        vm.expectRevert(OmegaL1FeeForwarder.NothingToFlush.selector);
        fwd.flushEth{value: gv}(g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas);
    }

    function test_l1_forwarder_unwrapWeth() public {
        vm.deal(address(this), 1 ether);
        wn.deposit{value: 1 ether}();
        wn.transfer(address(fwd), 1 ether);
        fwd.unwrapWeth();
        assertEq(address(fwd).balance, 1 ether);
        assertEq(wn.balanceOf(address(fwd)), 0);
    }

    // ================================================================== sends

    function test_publicSend_zeroByDefault() public {
        vm.prank(user);
        uint256 d = tr.send(address(usdc), 100e6, dest, 0, _dl());
        assertEq(d, 100e6);
        assertEq(usdc.balanceOf(dest), 100e6);
        assertEq(usdc.balanceOf(address(paySink)), 0);
        assertEq(cfg.feeBps(P_PUBLIC), 0);
        assertTrue(cfg.isProduct(P_PUBLIC), "product exists at 0");
    }

    function test_publicSend_configurableThroughTimelock() public {
        vm.prank(feeOwner);
        uint64 eta = cfg.setFee(P_PUBLIC, 5);
        assertGt(eta, 0, "raising from 0 is queued");
        vm.prank(user);
        tr.send{value: 1 ether}(address(0), 1 ether, dest, 0, _dl()); // still 0 during notice
        vm.warp(eta);
        cfg.applyFee(P_PUBLIC);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, 5, 0));
        tr.send{value: 1 ether}(address(0), 1 ether, dest, 0, _dl());
        uint256 d0 = dest.balance;
        vm.prank(user);
        tr.send{value: 1 ether}(Economics.NATIVE, 1 ether, dest, 5, _dl());
        assertEq(dest.balance - d0, 1 ether - 0.0005 ether);
        assertEq(address(paySink).balance, 0.0005 ether);
    }

    function test_send_badRecipients() public {
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaTransferFeeRouter.BadRecipient.selector, address(0)));
        tr.send(address(usdc), 1, address(0), 0, _dl());
        vm.expectRevert(abi.encodeWithSelector(OmegaTransferFeeRouter.BadRecipient.selector, address(tr)));
        tr.send(address(usdc), 1, address(tr), 0, _dl());
        vm.expectRevert(abi.encodeWithSelector(OmegaTransferFeeRouter.BadRecipient.selector, address(paySink)));
        tr.send(address(usdc), 1, address(paySink), 0, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.UnexpectedNative.selector);
        tr.send{value: 1}(address(usdc), 1, dest, 0, _dl());
        vm.stopPrank();
    }

    function _eph() internal pure returns (bytes memory) {
        return abi.encodePacked(bytes1(0x02), keccak256("ephemeral"));
    }

    function test_stealth_announcesThroughAnnouncer_callerIsRouter() public {
        address stealth = makeAddr("stealth");
        vm.recordLogs();
        vm.prank(user);
        uint256 d = tr.sendStealth{value: 1 ether}(address(0), 1 ether, stealth, _eph(), 0xab, false, 10, _dl());
        assertEq(d, 0.999 ether);
        assertEq(stealth.balance, 0.999 ether);
        assertEq(address(paySink).balance, 0.001 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter != address(ann) || logs[i].topics[0] != ANNOUNCEMENT_TOPIC) continue;
            found = true;
            assertEq(uint256(logs[i].topics[1]), 1, "scheme 1");
            assertEq(address(uint160(uint256(logs[i].topics[2]))), stealth, "stealth address indexed");
            assertEq(address(uint160(uint256(logs[i].topics[3]))), address(tr), "caller = router");
            (bytes memory e, bytes memory m) = abi.decode(logs[i].data, (bytes, bytes));
            assertEq(e, _eph());
            assertEq(m, hex"ab", "view tag only");
        }
        assertTrue(found, "announcement from the announcer contract");
    }

    function test_stealth_metadataCarriesDeliveredAmount_fot() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(200); // 2 %
        fot.mint(user, 1e24);
        vm.prank(user);
        fot.approve(address(tr), type(uint256).max);
        address stealth = makeAddr("stealth2");
        vm.recordLogs();
        vm.prank(user);
        uint256 d = tr.sendStealth(address(fot), 1e18, stealth, _eph(), 7, true, 10, _dl());
        assertEq(fot.balanceOf(stealth), d, "delivered measured at the stealth address");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes memory meta;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(ann)) (, meta) = abi.decode(logs[i].data, (bytes, bytes));
        }
        assertEq(meta, abi.encodePacked(uint8(7), bytes4(0xa9059cbb), address(fot), d));
        assertEq(fot.balanceOf(address(tr)), 0);
    }

    function test_stealth_nativeMetadataLayout() public {
        address stealth = makeAddr("stealth3");
        vm.recordLogs();
        vm.prank(user);
        tr.sendStealth{value: 1 ether}(address(0), 1 ether, stealth, _eph(), 1, true, 10, _dl());
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes memory meta;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(ann)) (, meta) = abi.decode(logs[i].data, (bytes, bytes));
        }
        assertEq(meta, abi.encodePacked(uint8(1), bytes4(0xeeeeeeee), Economics.NATIVE, uint256(0.999 ether)));
        assertEq(meta.length, 57);
    }

    function test_stealth_badEphemeralKey() public {
        vm.startPrank(user);
        vm.expectRevert(OmegaTransferFeeRouter.BadEphemeralKey.selector);
        tr.sendStealth{value: 1}(address(0), 1, dest, hex"04", 1, false, 10, _dl());
        bytes memory k = abi.encodePacked(bytes1(0x04), keccak256("x"));
        vm.expectRevert(OmegaTransferFeeRouter.BadEphemeralKey.selector);
        tr.sendStealth{value: 1}(address(0), 1, dest, k, 1, false, 10, _dl());
        vm.stopPrank();
    }

    // ================================================================== reentrancy

    function test_reentrancy_nativeRecipientCannotReenter() public {
        ReentrantReceiver r = new ReentrantReceiver();
        r.arm(address(tr), abi.encodeCall(OmegaTransferFeeRouter.send, (address(0), 0, dest, 0, _dl())));
        vm.prank(user);
        tr.send{value: 1 ether}(address(0), 1 ether, address(r), 0, _dl());
        assertTrue(r.reentered());
        assertFalse(r.reentryOk(), "re-entry refused");
        assertEq(address(r).balance, 1 ether);
    }

    function test_reentrancy_tokenCallbackCannotReenter() public {
        ReentrantERC20 t = new ReentrantERC20();
        t.mint(user, 1e20);
        vm.prank(user);
        t.approve(address(across), type(uint256).max);
        t.arm(address(across), abi.encodeCall(OmegaAcrossFeeWrapper.deposit, (_acrossParams(address(t), 1), 10, _dl())));
        vm.prank(user);
        across.deposit(_acrossParams(address(t), 1e18), 10, _dl());
        assertEq(t.reentryAttempts(), 1);
        assertFalse(t.lastCallSucceeded(), "nested deposit refused");
        assertEq(t.balanceOf(address(across)), 0);
    }

    // ================================================================== into the FeeCollector

    function test_fees_flowToFeeCollector() public {
        vm.prank(user);
        across.deposit(_acrossParams(address(usdc), 10_000e6), 10, _dl());
        vm.prank(user);
        tr.sendStealth{value: 1 ether}(address(0), 1 ether, makeAddr("s"), _eph(), 1, false, 10, _dl());

        bytes32 k1 = bridgeSink.flush(address(usdc));
        bytes32 k2 = paySink.flush(address(0));
        FeeCollector.Receipt memory r1 = collector.getReceipt(k1);
        FeeCollector.Receipt memory r2 = collector.getReceipt(k2);
        assertEq(r1.amount, 10e6);
        assertEq(r1.productId, BRIDGE_PID);
        assertEq(r2.amount, 0.001 ether);
        assertEq(r2.productId, PAY_PID);
        assertEq(r2.asset, Economics.NATIVE);
    }

    function test_quoteViews() public view {
        (uint256 f, uint16 b, uint256 n) = across.quoteFee(1e6);
        assertEq(f, 1e3);
        assertEq(b, 10);
        assertEq(n, 1e6 - 1e3);
        (f, b, n) = tr.quoteFee(P_PUBLIC, 1e6);
        assertEq(f, 0);
        assertEq(n, 1e6);
        (f,,) = cw.quoteFee(1 ether);
        assertEq(f, 0.001 ether);
        (f,,) = l1w.quoteFee(1 ether);
        assertEq(f, 0.001 ether);
    }

    /// The wrappers expose no owner / admin / pause / sweep: probe the usual selectors.
    function test_noAdminSurface() public {
        address[5] memory ws = [address(across), address(cw), address(l1w), address(fwd), address(tr)];
        bytes4[8] memory sels = [
            bytes4(keccak256("owner()")),
            bytes4(keccak256("admin()")),
            bytes4(keccak256("pause()")),
            bytes4(keccak256("paused()")),
            bytes4(keccak256("hasRole(bytes32,address)")),
            bytes4(keccak256("sweep(address)")),
            bytes4(keccak256("withdraw(address,uint256)")),
            bytes4(keccak256("rescue(address,address,uint256)"))
        ];
        for (uint256 i = 0; i < ws.length; ++i) {
            for (uint256 j = 0; j < sels.length; ++j) {
                (bool ok,) = ws[i].call(abi.encodePacked(sels[j], bytes32(0), bytes32(0)));
                assertFalse(ok, "unexpected admin function");
            }
        }
    }

    function test_strayTokensAreNeverUsed() public {
        usdc.mint(address(across), 5e6); // someone donates
        vm.prank(user);
        across.deposit(_acrossParams(address(usdc), 1e6), 10, _dl());
        assertEq(usdc.balanceOf(address(across)), 5e6, "donation untouched");
        assertEq(usdc.balanceOf(address(spoke)), 1e6 - 1e3);
    }

    function test_mockTokenSanity() public {
        MockERC20 t = new MockERC20("x", "x", 18);
        assertEq(t.decimals(), 18);
    }
}
