// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {XChainFixture, MockInboxMessenger, MockArbSysMessenger, RejectEth} from "./XChainFixture.sol";
import {OmegaXChainEndpoint} from "../../src/xchain/OmegaXChainEndpoint.sol";
import {OmegaXChainEndpointL1} from "../../src/xchain/OmegaXChainEndpointL1.sol";
import {OmegaXChainEndpointL2} from "../../src/xchain/OmegaXChainEndpointL2.sol";
import {IArbInboxMessenger} from "../../src/xchain/interfaces/IArbitrumMessaging.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {XChain} from "../../src/xchain/XChain.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";

/// Unit and fuzz tests of the Omega cross-chain endpoints on two simulated chains (ADR-004 §11 step 1).
contract OmegaXChainEndpointTest is XChainFixture {
    // =================================================================== happy paths

    function test_ethFrom4663_filledOnEthereum_relayerRepaidAfterVerifiedMessage() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.995 ether));
        assertEq(it.srcChainId, L2_CHAIN);
        assertEq(it.dstChainId, L1_CHAIN);
        assertEq(it.srcEndpoint, address(l2));
        assertEq(it.dstEndpoint, address(l1));
        assertEq(it.feeAmount, 0.001 ether, "10 bps");
        assertEq(it.inputAmount, 0.999 ether);
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Open));
        assertEq(l2.totalEscrowed(address(0)), 1 ether);
        assertEq(address(l2).balance, 1 ether);

        uint256 before = recipient.balance;
        assertEq(_fill(it), id, "same id on both sides");
        assertEq(recipient.balance - before, 0.995 ether, "recipient paid by the relayer on Ethereum");
        MockInboxMessenger.Ticket memory t = inbox.get(0);
        assertEq(t.to, address(l2), "retryable to the peer");
        assertEq(t.l2CallValue, 0);
        assertEq(t.excessFeeRefundAddress, relayer);
        assertEq(t.value, _valueL1(), "ticket fully paid by the filler");

        // Nothing moves on the source until the message is verified.
        assertEq(repay.balance, 0);
        assertTrue(_deliverToL2());
        assertEq(repay.balance, 0.999 ether, "escrow (net) to the relayer");
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Released));
        assertEq(l2.totalEscrowed(address(0)), 0);
        assertEq(l2.feesAccrued(address(0)), 0.001 ether);

        l2.flushFees(address(0));
        assertEq(sinkL2.received(address(0)), 0.001 ether, "fee to the Omega fee sink");
        assertEq(address(l2).balance, 0);
    }

    function test_tokenFromEthereum_filledOn4663_messageViaOutbox() public {
        (bytes32 id, XChain.Intent memory it) = _open(l1, user, _params(address(tokL1), 1_000e6, address(tokL2), 998e6));
        assertEq(tokL1.balanceOf(address(l1)), 1_000e6);
        _fill(it);
        assertEq(tokL2.balanceOf(recipient), 998e6);
        MockArbSysMessenger.Msg memory m = arbsys.get(0);
        assertEq(m.from, address(l2));
        assertEq(m.to, address(l1));
        assertTrue(_deliverToL1());
        assertEq(tokL1.balanceOf(repay), 999e6);
        assertEq(l1.feesAccrued(address(tokL1)), 1e6);
        assertEq(uint8(_status(l1, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Released));
        l1.flushFees(address(tokL1));
        assertEq(tokL1.balanceOf(address(sinkL1)), 1e6);
        assertEq(sinkL1.received(address(tokL1)), 1e6);
    }

    function test_notFilled_cancelOnDestination_fullRefundWithFee() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        uint256 before = user.balance;
        vm.warp(it.fillDeadline + 1);
        _cancel(it);
        assertEq(uint8(_fillStatus(l1, id)), uint8(OmegaXChainEndpoint.FillStatus.Cancelled));
        _deliverToL2();
        assertEq(user.balance - before, 1 ether, "full amount, fee included");
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Refunded));
        assertEq(l2.feesAccrued(address(0)), 0, "no fee on a refunded transfer");
    }

    function test_proofFreeRefund_onlyAfterGrace() public {
        (bytes32 id, XChain.Intent memory it) = _open(l1, user, _params(address(tokL1), 500e6, address(tokL2), 499e6));
        vm.warp(it.fillDeadline + GRACE - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotRefundable.selector, id));
        l1.refund(id);
        vm.warp(it.fillDeadline + GRACE);
        uint256 b = tokL1.balanceOf(user);
        vm.prank(makeAddr("anyone"));
        l1.refund(id);
        assertEq(tokL1.balanceOf(user) - b, 500e6);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotRefundable.selector, id));
        l1.refund(id);
    }

    // =================================================================== replay, ordering, double settlement

    function test_duplicateMessage_isNoop() public {
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _fill(it);
        MockInboxMessenger.Ticket memory t = inbox.get(0);
        _deliverToL2();
        uint256 b = repay.balance;
        _onL2();
        vm.prank(address(uint160(address(l1)) + ALIAS));
        vm.expectEmit(false, false, false, false, address(l2));
        emit OmegaXChainEndpoint.MessageDuplicate(bytes32(0));
        (bool ok,) = address(l2).call(t.data);
        assertTrue(ok);
        assertEq(repay.balance, b, "paid once");
    }

    function test_lateFillMessage_afterProofFreeRefund_paysNothing() public {
        (bytes32 id, XChain.Intent memory it) = _open(l1, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _fill(it); // filled on 4663 in time…
        vm.warp(it.fillDeadline + GRACE); // …but the relayer never executed the Outbox message within the grace
        uint256 ub = user.balance;
        l1.refund(id);
        assertEq(user.balance - ub, 1 ether);
        vm.recordLogs();
        _deliverToL1();
        assertEq(repay.balance, 0, "relayer bears the late-delivery risk");
        assertEq(uint8(_status(l1, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Refunded));
        assertEq(address(l1).balance, 0);
    }

    function test_fillTwice_andFillAfterCancel_andCancelAfterFill_revert() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _fill(it);
        _onL1();
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AlreadySettled.selector, id));
        l1.fill{value: 0.99 ether + _valueL1()}(it, repay, _gasL1());
        vm.warp(it.fillDeadline + 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AlreadySettled.selector, id));
        l1.cancelExpired{value: _valueL1()}(it, _gasL1());

        (bytes32 id2, XChain.Intent memory it2) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        vm.warp(it2.fillDeadline + 1);
        _cancel(it2);
        _onL1();
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.FillDeadlinePassed.selector, it2.fillDeadline));
        l1.fill{value: 0.99 ether + _valueL1()}(it2, repay, _gasL1());
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AlreadySettled.selector, id2));
        l1.cancelExpired{value: _valueL1()}(it2, _gasL1());
    }

    function test_cancelBeforeDeadline_reverts() public {
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _onL1();
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotExpired.selector, it.fillDeadline));
        l1.cancelExpired{value: _valueL1()}(it, _gasL1());
    }

    function test_crossDomainReplay_wrongChainOrEndpoint_refused() public {
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        // Same intent on a fork of Ethereum (another chain id): refused.
        vm.chainId(11155111);
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpoint.WrongDestination.selector);
        l1.fill{value: 0.99 ether + _valueL1()}(it, repay, _gasL1());
        // An intent naming another source endpoint (e.g. a redeployment): refused.
        _onL1();
        XChain.Intent memory forged = it;
        forged.srcEndpoint = makeAddr("redeployed");
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpoint.WrongSource.selector);
        l1.fill{value: 0.99 ether + _valueL1()}(forged, repay, _gasL1());
        // Destination endpoint must be this one.
        forged = it;
        forged.dstEndpoint = makeAddr("other");
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpoint.WrongDestination.selector);
        l1.fill{value: 0.99 ether + _valueL1()}(forged, repay, _gasL1());
    }

    function test_fillOfAlteredIntent_releasesNothing() public {
        // A relayer that pays less than asked produces a different id: the source escrow is untouched.
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        XChain.Intent memory cheap = it;
        cheap.outputAmount = 0.5 ether;
        _onL1();
        vm.prank(relayer);
        bytes32 other = l1.fill{value: 0.5 ether + _valueL1()}(cheap, repay, _gasL1());
        assertTrue(other != id);
        _deliverToL2();
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Open));
        assertEq(repay.balance, 0);
    }

    // =================================================================== message authentication

    function test_l2_receive_onlyFromAliasedPeer() public {
        bytes memory payload = abi.encode(uint8(1), bytes32(uint256(1)), repay);
        _onL2();
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        l2.receiveMessage(1, payload);
        vm.prank(address(l1)); // unaliased L1 address is not the L1 contract on L2
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        l2.receiveMessage(1, payload);
        vm.prank(address(uint160(makeAddr("not-peer")) + ALIAS));
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        l2.receiveMessage(1, payload);
    }

    function test_l1_receive_onlyBridgeWithPeerAsL2Sender() public {
        bytes memory payload = abi.encode(uint8(1), bytes32(uint256(1)), repay);
        _onL1();
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        l1.receiveMessage(1, payload);
        // Through the bridge, but the L2 sender is not the peer endpoint: the inner call reverts.
        (bool innerOk,) = _execOutcome(makeAddr("attacker-l2"), payload);
        assertFalse(innerOk, "rejected");
        // Through the bridge with the peer as L2 sender: accepted (an unknown intent is a no-op).
        (innerOk,) = _execOutcome(address(l2), payload);
        assertTrue(innerOk, "peer accepted");
        // The bridge's sender check: the peer address as msg.sender directly is not enough.
        vm.prank(address(l2));
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        l1.receiveMessage(1, payload);
    }

    function _execOutcome(address l2Sender, bytes memory payload) internal returns (bool, bytes memory) {
        return bridge.executeCall(l2Sender, address(l1), abi.encodeCall(l1.receiveMessage, (1, payload)));
    }

    function test_noPeer_receiveAndRouteRefused() public {
        OmegaXChainEndpointL2 lone = new OmegaXChainEndpointL2(_cfg(feeL2, address(sinkL2), L1_CHAIN, address(0)), _limits(address(tokL2)));
        vm.prank(address(uint160(address(l1)) + ALIAS));
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        lone.receiveMessage(1, abi.encode(uint8(1), bytes32(0), repay));
        _onL2();
        vm.prank(user);
        vm.expectRevert(OmegaXChainEndpoint.NoPeer.selector);
        lone.open{value: 1 ether}(_params(address(0), 1 ether, address(0), 0.9 ether));
    }

    // =================================================================== fees

    function test_fee_aboveSigned_reverts_andLockedAtOpen() public {
        vm.prank(owner);
        feeL2.setFee(PRODUCT, 5); // decrease: immediate
        OmegaXChainEndpoint.OpenParams memory p = _params(address(0), 1 ether, address(0), 0.99 ether);
        p.maxFeeBps = 5;
        (, XChain.Intent memory it) = _open(l2, user, p);
        assertEq(it.feeAmount, 0.0005 ether);
        // A later rise does not change an open intent.
        vm.prank(owner);
        feeL2.setFee(PRODUCT, 50);
        vm.warp(block.timestamp + 3 days);
        feeL2.applyFee(PRODUCT);
        assertEq(feeL2.feeBps(PRODUCT), 50);
        _onL2();
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.FeeAboveSigned.selector, uint16(50), uint16(10)));
        l2.open{value: 1 ether}(_params(address(0), 1 ether, address(0), 0.99 ether)); // maxFeeBps 10 < 50 (deadline refreshed)
        (,,,,, uint128 lockedFee) = l2.escrows(XChain.intentId(it));
        assertEq(lockedFee, 0.0005 ether, "fee fixed when the user opened");
    }

    function test_fee_zero_noFee() public {
        vm.prank(owner);
        feeL2.setFee(PRODUCT, 0);
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        assertEq(it.feeAmount, 0);
        assertEq(it.inputAmount, 1 ether);
        (uint256 fee, uint16 bps, uint256 net) = l2.quoteFee(1 ether);
        assertEq(fee, 0);
        assertEq(bps, 0);
        assertEq(net, 1 ether);
    }

    function testFuzz_fee_splitExact(uint96 amount, uint16 bps) public {
        bps = uint16(bound(bps, 0, 100));
        amount = uint96(bound(amount, 1, 100 ether));
        vm.prank(owner);
        feeL2.setFee(PRODUCT, 0);
        if (bps > 0) {
            vm.prank(owner);
            feeL2.setFee(PRODUCT, bps);
            vm.warp(block.timestamp + 2 days);
            feeL2.applyFee(PRODUCT);
        }
        OmegaXChainEndpoint.OpenParams memory p = _params(address(0), amount, address(0), 1);
        p.maxFeeBps = bps;
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, p);
        assertEq(it.feeAmount, uint256(amount) * bps / 10_000);
        assertEq(it.inputAmount + it.feeAmount, amount);
        (,,,, uint128 a, uint128 f) = l2.escrows(id);
        assertEq(uint256(a) + f, amount);
    }

    // =================================================================== intake checks

    function test_open_validation() public {
        _onL2();
        OmegaXChainEndpoint.OpenParams memory p = _params(address(0), 1 ether, address(0), 0.99 ether);
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NativeValueMismatch.selector, 1 ether, 0.5 ether));
        l2.open{value: 0.5 ether}(p);
        p.recipient = address(0);
        vm.expectRevert(OmegaXChainEndpoint.ZeroAddress.selector);
        l2.open{value: 1 ether}(p);
        p = _params(address(0), 1 ether, address(0), 0);
        vm.expectRevert(OmegaXChainEndpoint.ZeroAmount.selector);
        l2.open{value: 1 ether}(p);
        p = _params(address(0), 1 ether, address(0), 1);
        p.fillDeadline = uint64(block.timestamp + 1 minutes);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.BadFillDeadline.selector, p.fillDeadline));
        l2.open{value: 1 ether}(p);
        p.fillDeadline = uint64(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.BadFillDeadline.selector, p.fillDeadline));
        l2.open{value: 1 ether}(p);
        p = _params(address(0), 1 ether, address(0), 1);
        p.deadline = uint64(block.timestamp - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.Expired.selector, p.deadline));
        l2.open{value: 1 ether}(p);
        vm.stopPrank();
    }

    function test_open_feeOnTransferToken_refused() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        vm.prank(owner);
        l2.setLimits(address(fot), 1e24, 1e24);
        vm.warp(block.timestamp + DELAY);
        l2.applyLimits(address(fot));
        fot.mint(user, 1e20);
        _onL2();
        vm.startPrank(user);
        fot.approve(address(l2), 1e18);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.InexactTransfer.selector, 1e18, 0.99e18));
        l2.open(_params(address(fot), 1e18, address(0), 1));
        vm.stopPrank();
    }

    function test_open_erc20_rejectsMsgValue() public {
        _onL2();
        vm.startPrank(user);
        tokL2.approve(address(l2), 1e6);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NativeValueMismatch.selector, 0, 1));
        l2.open{value: 1}(_params(address(tokL2), 1e6, address(tokL1), 1));
        vm.stopPrank();
    }

    function test_fill_valueAndExactTransfer() public {
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _onL1();
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NativeValueMismatch.selector, 0.99 ether + _valueL1(), 0.99 ether));
        l1.fill{value: 0.99 ether}(it, repay, _gasL1());
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpoint.ZeroAddress.selector);
        l1.fill{value: 0.99 ether + _valueL1()}(it, address(0), _gasL1());
        // Malformed / probe-value retryable gas.
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpointL1.BadTransport.selector);
        l1.fill{value: 0.99 ether + 1}(it, repay, abi.encode(uint256(1), uint256(1), uint256(1)));
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpointL1.BadTransport.selector);
        l1.fill{value: 0.99 ether}(it, repay, "");
    }

    function test_l2_transportMustBeEmpty() public {
        (, XChain.Intent memory it) = _open(l1, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _onL2();
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpointL2.BadTransport.selector);
        l2.fill{value: 0.99 ether}(it, repay, hex"01");
        assertEq(l2.messageValue(""), 0);
        assertEq(l1.messageValue(_gasL1()), _valueL1());
    }

    // =================================================================== limits

    function test_limits_assetNotEnabled_perIntent_window() public {
        MockERC20 other = new MockERC20("x", "x", 18);
        _onL2();
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AssetNotEnabled.selector, address(other)));
        l2.open(_params(address(other), 1, address(0), 1));
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AboveIntentCap.selector, 101 ether, 100 ether));
        l2.open{value: 101 ether}(_params(address(0), 101 ether, address(0), 1));
        // Window: 1000 ETH per day.
        vm.deal(user, 10_000 ether);
        for (uint256 i = 0; i < 10; ++i) _open(l2, user, _params(address(0), 100 ether, address(0), 1));
        (, uint256 avail) = l2.availableIntake(address(0));
        assertEq(avail, 0);
        _onL2();
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AboveWindowCap.selector, 1 ether, 0));
        l2.open{value: 1 ether}(_params(address(0), 1 ether, address(0), 1));
        // Refills linearly: half a day later, 500 ETH.
        vm.warp(block.timestamp + 12 hours);
        (, avail) = l2.availableIntake(address(0));
        assertEq(avail, 500 ether);
        _open(l2, user, _params(address(0), 100 ether, address(0), 1));
    }

    function test_limits_lowerImmediate_guardian_raiseQueued_ownerOnly() public {
        vm.prank(guardian);
        l2.setLimits(address(0), 0, 0); // incident: disable ETH at once
        _onL2();
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AssetNotEnabled.selector, address(0)));
        l2.open{value: 1 ether}(_params(address(0), 1 ether, address(0), 1));
        vm.prank(guardian);
        vm.expectRevert(OmegaXChainEndpoint.NotOwner.selector);
        l2.setLimits(address(0), 1 ether, 10 ether);
        vm.prank(owner);
        l2.setLimits(address(0), 1 ether, 10 ether);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotYetDue.selector, uint64(block.timestamp + DELAY)));
        l2.applyLimits(address(0));
        vm.warp(block.timestamp + DELAY);
        l2.applyLimits(address(0)); // anyone
        (uint128 pi, uint128 pw) = l2.limits(address(0));
        assertEq(pi, 1 ether);
        assertEq(pw, 10 ether);
        // A queued raise is cancelled by an immediate decrease.
        vm.prank(owner);
        l2.setLimits(address(0), 5 ether, 50 ether);
        vm.prank(guardian);
        l2.setLimits(address(0), 0.5 ether, 5 ether);
        (,, uint64 eta) = l2.pendingLimits(address(0));
        assertEq(eta, 0);
        vm.expectRevert(OmegaXChainEndpoint.BadLimits.selector);
        vm.prank(owner);
        l2.setLimits(address(0), 2 ether, 1 ether);
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(OmegaXChainEndpoint.NotOwnerOrGuardian.selector);
        l2.setLimits(address(0), 0, 0);
    }

    function testFuzz_bucket_neverAboveCapacityPlusRefill(uint64[6] memory gaps, uint96[6] memory amounts) public {
        vm.deal(user, 1e30);
        uint256 t0 = block.timestamp;
        uint256 taken;
        for (uint256 i = 0; i < 6; ++i) {
            vm.warp(block.timestamp + bound(gaps[i], 0, 2 days));
            uint256 a = bound(amounts[i], 1, 100 ether);
            _onL2();
            vm.prank(user);
            try l2.open{value: a}(_params(address(0), a, address(0), 1)) {
                taken += a;
            } catch {}
        }
        uint256 elapsed = block.timestamp - t0;
        assertLe(taken, 1_000 ether + elapsed * 1_000 ether / 1 days, "intake bounded by capacity + linear refill");
    }

    // =================================================================== pause

    function test_pause_stopsIntakeOnly() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        (, XChain.Intent memory it2) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        vm.prank(guardian);
        l2.pause();
        vm.prank(guardian);
        l1.pause();
        _onL2();
        vm.prank(user);
        vm.expectRevert(OmegaXChainEndpoint.IntakePaused.selector);
        l2.open{value: 1 ether}(_params(address(0), 1 ether, address(0), 1));
        _fill(it); // fills keep working
        _deliverToL2(); // verified releases keep working
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Released));
        vm.warp(it2.fillDeadline + 1);
        _cancel(it2);
        _deliverToL2(); // refunds keep working
        vm.prank(guardian);
        vm.expectRevert(OmegaXChainEndpoint.NotOwner.selector);
        l2.unpause();
        vm.prank(owner);
        l2.unpause();
        assertFalse(l2.paused());
    }

    // =================================================================== peer

    function test_peer_writeOnce_timelocked() public {
        OmegaXChainEndpointL2 e = new OmegaXChainEndpointL2(_cfg(feeL2, address(sinkL2), L1_CHAIN, address(0)), _limits(address(tokL2)));
        address p = makeAddr("l1-endpoint");
        vm.prank(guardian);
        vm.expectRevert(OmegaXChainEndpoint.NotOwner.selector);
        e.proposePeer(p);
        vm.prank(owner);
        e.proposePeer(p);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotYetDue.selector, uint64(block.timestamp + DELAY)));
        e.activatePeer();
        vm.prank(guardian);
        e.cancelPeer();
        vm.expectRevert(OmegaXChainEndpoint.NothingQueued.selector);
        e.activatePeer();
        vm.prank(owner);
        e.proposePeer(p);
        vm.warp(block.timestamp + DELAY);
        e.activatePeer();
        assertEq(e.peer(), p);
        vm.prank(owner);
        vm.expectRevert(OmegaXChainEndpoint.PeerAlreadySet.selector);
        e.proposePeer(makeAddr("other"));
        vm.prank(owner);
        vm.expectRevert(OmegaXChainEndpoint.PeerAlreadySet.selector);
        l2.proposePeer(makeAddr("other"));
    }

    // =================================================================== pull payments

    function test_payoutToRejectingAccount_becomesClaimableCredit() public {
        RejectEth rj = new RejectEth();
        vm.deal(address(rj), 2 ether);
        (bytes32 id, XChain.Intent memory it) = _open(l2, address(rj), _params(address(0), 1 ether, address(0), 0.99 ether));
        vm.warp(it.fillDeadline + 1);
        _cancel(it);
        _deliverToL2(); // the message must not revert even though the depositor refuses ETH
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Refunded));
        assertEq(l2.owed(address(rj), address(0)), 1 ether);
        assertEq(l2.totalOwed(address(0)), 1 ether);
        address to = makeAddr("rj-eoa");
        rj.claimFrom(l2, address(0), to);
        assertEq(to.balance, 1 ether);
        assertEq(l2.totalOwed(address(0)), 0);
        vm.expectRevert(OmegaXChainEndpoint.NothingOwed.selector);
        rj.claimFrom(l2, address(0), to);
    }

    // =================================================================== governance

    function test_ownership_twoStep_andGuardian() public {
        address n = makeAddr("new-owner");
        vm.prank(owner);
        l2.transferOwnership(n);
        assertEq(l2.owner(), owner);
        vm.expectRevert(OmegaXChainEndpoint.NotPendingOwner.selector);
        l2.acceptOwnership();
        vm.prank(n);
        l2.acceptOwnership();
        assertEq(l2.owner(), n);
        vm.prank(owner);
        vm.expectRevert(OmegaXChainEndpoint.NotOwner.selector);
        l2.setGuardian(owner);
        vm.prank(n);
        l2.setGuardian(address(0));
        vm.prank(guardian);
        vm.expectRevert(OmegaXChainEndpoint.NotOwnerOrGuardian.selector);
        l2.pause();
    }

    function test_constructor_validation() public {
        OmegaXChainEndpoint.AssetLimit[] memory none = new OmegaXChainEndpoint.AssetLimit[](0);
        OmegaXChainEndpoint.EndpointConfig memory c = _cfg(feeL2, address(sinkL2), L1_CHAIN, address(0));
        c.owner = address(0);
        vm.expectRevert(OmegaXChainEndpoint.ZeroAddress.selector);
        new OmegaXChainEndpointL2(c, none);
        c = _cfg(feeL2, makeAddr("no-code"), L1_CHAIN, address(0));
        vm.expectRevert(OmegaXChainEndpoint.InvalidConfig.selector);
        new OmegaXChainEndpointL2(c, none);
        c = _cfg(feeL2, address(sinkL2), block.chainid, address(0));
        vm.expectRevert(OmegaXChainEndpoint.InvalidConfig.selector);
        new OmegaXChainEndpointL2(c, none);
        c = _cfg(feeL2, address(sinkL2), L1_CHAIN, address(0));
        c.refundGrace = 7 days;
        vm.expectRevert(OmegaXChainEndpoint.InvalidConfig.selector);
        new OmegaXChainEndpointL2(c, none);
        c.refundGrace = GRACE;
        c.configDelay = 1 hours;
        vm.expectRevert(OmegaXChainEndpoint.InvalidConfig.selector);
        new OmegaXChainEndpointL2(c, none);
        c.configDelay = DELAY;
        vm.expectRevert(OmegaXChainEndpoint.InvalidConfig.selector);
        new OmegaXChainEndpointL1(c, none, IArbInboxMessenger(makeAddr("no-inbox")));
        OmegaXChainEndpoint.AssetLimit[] memory bad = new OmegaXChainEndpoint.AssetLimit[](1);
        bad[0] = OmegaXChainEndpoint.AssetLimit(address(0), 2, 1);
        vm.expectRevert(OmegaXChainEndpoint.BadLimits.selector);
        new OmegaXChainEndpointL2(c, bad);
    }

    function test_noAdminExit_forEscrow() public {
        // The owner has no function that moves escrowed funds: only fills, verified messages, refunds and claims do.
        _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        bytes4[5] memory adminish = [bytes4(keccak256("withdraw(address,uint256)")), bytes4(keccak256("sweep(address)")), bytes4(keccak256("rescue(address,address,uint256)")), bytes4(keccak256("upgradeTo(address)")), bytes4(keccak256("emergencyWithdraw(address)"))];
        for (uint256 i = 0; i < adminish.length; ++i) {
            vm.prank(owner);
            (bool ok,) = address(l2).call(abi.encodeWithSelector(adminish[i], owner, 1 ether));
            assertFalse(ok);
        }
        assertEq(address(l2).balance, 1 ether);
    }

    function test_flushFees_nothing_reverts() public {
        vm.expectRevert(OmegaXChainEndpoint.ZeroAmount.selector);
        l2.flushFees(address(0));
    }
}
