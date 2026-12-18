// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {XChainFixture, MockInboxMessenger, MockArbSysMessenger, MockXFeeSink} from "../../xchain/XChainFixture.sol";
import {OmegaXChainEndpoint} from "../../../src/xchain/OmegaXChainEndpoint.sol";
import {OmegaXChainEndpointL1} from "../../../src/xchain/OmegaXChainEndpointL1.sol";
import {OmegaXChainEndpointL2} from "../../../src/xchain/OmegaXChainEndpointL2.sol";
import {IArbInboxMessenger} from "../../../src/xchain/interfaces/IArbitrumMessaging.sol";
import {XChain} from "../../../src/xchain/XChain.sol";
import {FeeOnTransferERC20} from "../../../src/mocks/FeeOnTransferERC20.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// Depositor contract that tries to re-enter the endpoint when it is paid, then refuses the payment.
contract ReentrantDepositor {
    OmegaXChainEndpoint public e;
    bytes32 public id;
    bool public reentered;

    function setUp(OmegaXChainEndpoint e_) external {
        e = e_;
    }

    function open(OmegaXChainEndpoint.OpenParams calldata p) external payable returns (bytes32) {
        id = e.open{value: msg.value}(p);
        return id;
    }

    receive() external payable {
        // Re-enter: refund the same id again, and claim. Both must fail (nonReentrant), so the payout becomes a credit.
        (bool a,) = address(e).call(abi.encodeCall(OmegaXChainEndpoint.refund, (id)));
        (bool b,) = address(e).call(abi.encodeCall(OmegaXChainEndpoint.claim, (address(0), address(this))));
        reentered = a || b;
        revert("refuse");
    }
}

/// Round 3 red team, track A: the Omega cross-chain endpoints.
contract RT3XChainTest is XChainFixture {
    address internal attacker = makeAddr("rt3-attacker");
    address internal relayerB = makeAddr("rt3-relayer-b");
    address internal repayB = makeAddr("rt3-relayer-b-repay");

    function setUp() public override {
        super.setUp();
        vm.deal(attacker, 100 ether);
        vm.deal(relayerB, 100 ether);
        tokL1.mint(relayerB, 1e15);
        vm.prank(relayerB);
        tokL1.approve(address(l1), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    /// Cheapest legal retryable parameters: auto-redeem can never run at 2 wei per gas on the child chain, so the
    /// ticket waits for a manual redeem, and its beneficiary (callValueRefundAddress = caller) may cancel it.
    function _griefGas() internal pure returns (bytes memory) {
        return abi.encode(uint256(1), uint256(100_000), uint256(2));
    }

    function _griefValue() internal pure returns (uint256) {
        return 1 + 100_000 * 2;
    }

    /// Low-level resend, so this file compiles (and the assertion fails) against an endpoint without resendMessage.
    function _resend(OmegaXChainEndpoint e, address who, bytes32 id, bytes memory transport, uint256 value)
        internal
        returns (bool ok)
    {
        vm.prank(who);
        (ok,) = address(e).call{value: value}(abi.encodeWithSignature("resendMessage(bytes32,bytes)", id, transport));
    }

    /// The ticket is lost: cancelled by its beneficiary or expired after 7 days without a redeem. Skip it.
    function _dropNextL2Delivery() internal {
        deliveredL2++;
    }

    function _escrowAmount(OmegaXChainEndpoint e, bytes32 id) internal view returns (uint128 amount, uint128 fee) {
        (,,,, amount, fee) = e.escrows(id);
    }

    // =================================================================== RT3-X-01

    /// A griefer calls cancelExpired on Ethereum first, with the cheapest parameters. They are the retryable's
    /// beneficiary and cancel it (or let it expire). Before the fix the destination was Cancelled forever and no
    /// second CANCELLED could be sent: the depositor waited fillDeadline + REFUND_GRACE (10 days) for the refund.
    function test_RT3_X01_griefedCancelTicket_resendRefundsWithinMinutes() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        vm.warp(it.fillDeadline + 1);
        _onL1();
        vm.prank(attacker);
        l1.cancelExpired{value: _griefValue()}(it, _griefGas());
        MockInboxMessenger.Ticket memory t = inbox.get(inbox.count() - 1);
        assertEq(t.callValueRefundAddress, attacker, "the griefer is the ticket's beneficiary (may cancel it)");
        assertEq(t.maxFeePerGas, 2, "2 wei per gas: never auto-redeemed");
        _dropNextL2Delivery();

        // The honest path that existed before: a second cancel. Refused.
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AlreadySettled.selector, id));
        l1.cancelExpired{value: _valueL1()}(it, _gasL1());

        // The fix: the depositor (or a watcher) re-sends the recorded outcome with its own ticket.
        uint256 before = user.balance;
        assertTrue(_resend(l1, user, id, _gasL1(), _valueL1()), "resendMessage of the CANCELLED outcome");
        assertEq(inbox.get(inbox.count() - 1).callValueRefundAddress, user, "the new ticket is the resender's own");
        assertTrue(_deliverToL2());
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Refunded), "refunded via message");
        assertEq(user.balance - before + _valueL1(), 1 ether, "full refund (fee included), minus the resend ticket");
        assertLt(block.timestamp, it.fillDeadline + GRACE, "well before the proof-free refund");
    }

    /// Same root cause, worse outcome: the relayer's FILLED ticket (Ethereum → 4663) expires unredeemed. Before the
    /// fix the relayer could never be repaid and, after the grace period, the depositor was refunded too: the
    /// recipient AND the depositor were paid, from the relayer's pocket.
    function test_RT3_X01_lostFilledTicket_relayerResends_noDoublePayout() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        _fill(it);
        _dropNextL2Delivery();
        assertTrue(_resend(l1, relayer, id, _gasL1(), _valueL1()), "relayer re-sends FILLED");
        uint256 r0 = repay.balance;
        assertTrue(_deliverToL2());
        (uint128 net,) = _escrowAmount(l2, id);
        assertEq(repay.balance - r0, net, "relayer repaid through the re-sent message");
        // A further resend (anyone) and the proof-free refund both change nothing.
        assertTrue(_resend(l1, attacker, id, _gasL1(), _valueL1()));
        assertTrue(_deliverToL2());
        vm.warp(it.fillDeadline + GRACE + 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotRefundable.selector, id));
        l2.refund(id);
        assertEq(repay.balance - r0, net, "paid once");
    }

    /// The 4663 side (ArbSys messages are never lost, but resending must be harmless there too).
    function test_RT3_X01_l2Resend_filledFromEthereum_paysOnce() public {
        (bytes32 id, XChain.Intent memory it) = _open(l1, user, _params(address(tokL1), 1e9, address(tokL2), 9e8));
        _fill(it);
        assertTrue(_resend(l2, attacker, id, "", 0));
        assertTrue(_resend(l2, attacker, id, "", 0));
        uint256 r0 = tokL1.balanceOf(repay);
        while (_deliverToL1()) {}
        (uint128 net,) = _escrowAmount(l1, id);
        assertEq(tokL1.balanceOf(repay) - r0, net, "three FILLED messages, one release");
        assertEq(uint8(_status(l1, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Released));
    }

    function test_RT3_X01_resend_unsettledOrWrongValue_refused() public {
        (bytes32 id,) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        assertFalse(_resend(l1, attacker, id, _gasL1(), _valueL1()), "nothing recorded for this id on the destination");
        assertFalse(_resend(l1, attacker, keccak256("nope"), _gasL1(), _valueL1()));
    }

    /// Fuzz: any number of resends, any delivery order, the proof-free refund at any time: at most one payout, and
    /// it is the one the destination recorded.
    function testFuzz_RT3_X01_resendsNeverPayTwice(uint8 resends, bool filled, uint8 dropMask, bool tryRefund) public {
        resends = uint8(bound(resends, 0, 5));
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        if (filled) _fill(it);
        else {
            vm.warp(it.fillDeadline + 1);
            _cancel(it);
        }
        for (uint256 i = 0; i < resends; ++i) assertTrue(_resend(l1, attacker, id, _gasL1(), _valueL1()));
        if (tryRefund) vm.warp(it.fillDeadline + GRACE + 1);
        uint256 u0 = user.balance;
        uint256 r0 = repay.balance;
        if (tryRefund) {
            _onL2();
            l2.refund(id);
        }
        for (uint256 i = 0; i <= resends; ++i) {
            if ((dropMask >> i) & 1 == 1) _dropNextL2Delivery();
            else _deliverToL2();
        }
        uint256 paidUser = user.balance - u0;
        uint256 paidRelayer = repay.balance - r0;
        assertTrue(paidUser == 0 || paidRelayer == 0, "never both");
        assertLe(paidUser, 1 ether);
        (uint128 net,) = _escrowAmount(l2, id);
        assertLe(paidRelayer, net);
        if (!filled) assertEq(paidRelayer, 0, "a cancelled intent never pays a relayer");
    }

    // =================================================================== RT3-X-02 (documented behaviour)

    /// Token bucket: a full bucket at t0 plus a full linear refill: just under 2 × perWindow within 24 h.
    function test_RT3_X02_bucket_allowsNearlyTwicePerWindowIn24h() public {
        _onL2();
        (uint128 perIntent, uint128 perWindow) = l2.limits(address(0));
        uint256 t0 = block.timestamp;
        uint256 total;
        for (uint256 i = 0; i < perWindow / perIntent; ++i) {
            _open(l2, user, _params(address(0), perIntent, address(0), 1));
            total += perIntent;
        }
        vm.warp(t0 + 1 days - 60);
        vm.deal(user, 10_000 ether);
        (, uint256 avail) = l2.availableIntake(address(0));
        while (avail >= perIntent) {
            _open(l2, user, _params(address(0), perIntent, address(0), 1));
            total += perIntent;
            (, avail) = l2.availableIntake(address(0));
        }
        assertLt(block.timestamp - t0, 1 days);
        assertGe(total, uint256(perWindow) * 19 / 10, "about 2 x perWindow inside one 24 h interval");
        assertLt(total, uint256(perWindow) * 2);
    }

    // =================================================================== RT3-X-03 (operational)

    /// The Ethereum endpoint is active at once (initialPeer); the 4663 endpoint only after its CONFIG_DELAY. In that
    /// gap an intent opened on Ethereum can be neither filled nor cancelled on 4663: only the proof-free refund after
    /// fillDeadline + REFUND_GRACE returns it. Nothing is lost; it is a 10-day lock. Fix: procedure (docs).
    function test_RT3_X03_ethereumOpensBeforePeerLiveOn4663_lockedUntilGrace() public {
        _onL2();
        OmegaXChainEndpointL2 l2b = new OmegaXChainEndpointL2(_cfg(feeL2, address(sinkL2), L1_CHAIN, address(0)), _limits(address(tokL2)));
        _onL1();
        OmegaXChainEndpointL1 l1b =
            new OmegaXChainEndpointL1(_cfg(feeL1, address(sinkL1), L2_CHAIN, address(l2b)), _limits(address(tokL1)), IArbInboxMessenger(address(inbox)));
        OmegaXChainEndpoint.OpenParams memory p = _params(address(0), 1 ether, address(0), 0.99 ether);
        vm.recordLogs();
        vm.prank(user);
        bytes32 id = l1b.open{value: 1 ether}(p);
        XChain.Intent memory it = _intentFromLogs(id);
        _onL2();
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpoint.WrongSource.selector);
        l2b.fill{value: it.outputAmount}(it, repay, "");
        vm.warp(it.fillDeadline + 1);
        vm.expectRevert(OmegaXChainEndpoint.WrongSource.selector);
        l2b.cancelExpired(it, "");
        _onL1();
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotRefundable.selector, id));
        l1b.refund(id);
        vm.warp(it.fillDeadline + GRACE);
        uint256 b = user.balance;
        l1b.refund(id);
        assertEq(user.balance - b, 1 ether, "returned only after the grace period");
    }

    // =================================================================== refuted attacks

    /// Message forgery on 4663: the un-aliased peer address, the alias of another Ethereum contract, the peer's alias
    /// of the WRONG direction (alias applied twice), a plain caller.
    function test_RT3_refuted_l2_forgedSenders() public {
        (bytes32 id,) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        bytes memory payload = abi.encode(XChain.MSG_FILLED, id, attacker);
        address[4] memory senders = [address(l1), address(uint160(attacker) + ALIAS), address(uint160(address(l1)) + 2 * ALIAS), attacker];
        for (uint256 i = 0; i < senders.length; ++i) {
            vm.prank(senders[i]);
            vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
            l2.receiveMessage(1, payload);
        }
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Open));
    }

    /// Message forgery on Ethereum: the Outbox's l2ToL1Sender is set to the peer but the caller is not the Bridge
    /// (a contract that calls receiveMessage itself); the Bridge relays a message from another 4663 sender.
    function test_RT3_refuted_l1_outboxSpoofing() public {
        (bytes32 id,) = _open(l1, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        bytes memory payload = abi.encode(XChain.MSG_FILLED, id, attacker);
        bridge.outbox().set(address(l2)); // the real Outbox only sets this during executeTransaction
        vm.prank(attacker);
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        l1.receiveMessage(1, payload);
        bridge.outbox().set(address(0));
        _onL1();
        (bool ok, bytes memory ret) = bridge.executeCall(attacker, address(l1), abi.encodeCall(OmegaXChainEndpoint.receiveMessage, (1, payload)));
        assertFalse(ok);
        assertEq(bytes4(ret), OmegaXChainEndpoint.NotFromPeer.selector);
        assertEq(uint8(_status(l1, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Open));
    }

    /// Relayer B front-runs relayer A's fill. B paid the recipient, so B is repaid; A's transaction reverts before any
    /// of A's tokens move. The recipient is paid exactly once.
    function test_RT3_refuted_frontRunFill_onlyThePayerIsCredited() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(tokL2), 1e9, address(tokL1), 9e8));
        _onL1();
        uint256 aBefore = tokL1.balanceOf(relayer);
        vm.prank(relayerB);
        l1.fill{value: _valueL1()}(it, repayB, _gasL1());
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.AlreadySettled.selector, id));
        l1.fill{value: _valueL1()}(it, repay, _gasL1());
        assertEq(tokL1.balanceOf(relayer), aBefore, "A paid nothing");
        assertEq(tokL1.balanceOf(recipient), 9e8, "recipient paid once");
        _deliverToL2();
        (uint128 net,) = _escrowAmount(l2, id);
        assertEq(tokL2.balanceOf(repayB), net, "B repaid");
        assertEq(tokL2.balanceOf(repay), 0, "A not repaid");
    }

    /// A fill naming another recipient / amount / token is a different intent id: its FILLED message releases nothing
    /// and the real escrow stays open for an honest fill or the refund.
    function test_RT3_refuted_fillWithChangedFields_releasesNothing() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        XChain.Intent[3] memory bad;
        for (uint256 i = 0; i < 3; ++i) bad[i] = abi.decode(abi.encode(it), (XChain.Intent)); // independent copies
        bad[0].recipient = attacker;
        bad[1].outputAmount = 1;
        bad[2].outputAsset = address(tokL1);
        bad[2].outputAmount = 1;
        tokL1.mint(attacker, 1);
        vm.prank(attacker);
        tokL1.approve(address(l1), 1);
        _onL1();
        for (uint256 i = 0; i < 3; ++i) {
            vm.prank(attacker);
            l1.fill{value: (bad[i].outputAsset == address(0) ? bad[i].outputAmount : 0) + _valueL1()}(bad[i], attacker, _gasL1());
        }
        while (_deliverToL2()) {}
        assertEq(uint8(_status(l2, id)), uint8(OmegaXChainEndpoint.EscrowStatus.Open), "real escrow untouched");
        assertEq(l2.owed(attacker, address(0)), 0);
    }

    /// Fee-on-transfer as the OUTPUT asset: a relayer cannot "fill" with less than outputAmount arriving.
    function test_RT3_refuted_fillWithFeeOnTransferOutput_refused() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        fot.mint(relayer, 1e24);
        vm.prank(relayer);
        fot.approve(address(l1), type(uint256).max);
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(fot), 1e18));
        _onL1();
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.InexactTransfer.selector, 1e18, 99e16));
        l1.fill{value: _valueL1()}(it, repay, _gasL1());
    }

    /// A depositor contract that re-enters refund / claim from its receive hook and then refuses the ETH: both inner
    /// calls fail (nonReentrant), the refund becomes a claimable credit, paid once.
    function test_RT3_refuted_reentrantDepositor_creditedOnce() public {
        ReentrantDepositor d = new ReentrantDepositor();
        d.setUp(l2);
        vm.deal(address(d), 0);
        _onL2();
        OmegaXChainEndpoint.OpenParams memory p = _params(address(0), 1 ether, address(0), 0.99 ether);
        vm.recordLogs();
        bytes32 id = d.open{value: 1 ether}(p);
        XChain.Intent memory it = _intentFromLogs(id);
        vm.warp(it.fillDeadline + GRACE);
        l2.refund(id);
        assertEq(l2.owed(address(d), address(0)), 1 ether, "credited once");
        assertEq(l2.totalOwed(address(0)), 1 ether);
        assertEq(address(l2).balance, 1 ether, "still held for the claim");
        vm.expectRevert(abi.encodeWithSelector(OmegaXChainEndpoint.NotRefundable.selector, id));
        l2.refund(id);
    }

    /// The fee rate changes between open and delivery (up to the 1 % ceiling, or to zero): the escrow pays the fee
    /// fixed at open, the relayer the net fixed at open.
    function test_RT3_refuted_feeChangeInFlight_usesOpenTimeFee() public {
        (bytes32 id, XChain.Intent memory it) = _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        vm.mockCall(address(feeL2), abi.encodeWithSignature("feeBps(bytes32)", PRODUCT), abi.encode(uint16(100)));
        _fill(it);
        _deliverToL2();
        assertEq(l2.feesAccrued(address(0)), it.feeAmount);
        assertEq(repay.balance, it.inputAmount);
        assertEq(it.feeAmount, 1 ether * 10 / 10_000);
    }

    /// The peer can never change after it is set, so a peer switch cannot strand or redirect escrows in flight.
    function test_RT3_refuted_peerChangeMidFlight() public {
        _open(l2, user, _params(address(0), 1 ether, address(0), 0.99 ether));
        vm.prank(owner);
        vm.expectRevert(OmegaXChainEndpoint.PeerAlreadySet.selector);
        l2.proposePeer(attacker);
        vm.expectRevert(OmegaXChainEndpoint.NothingQueued.selector);
        l2.activatePeer();
    }

    /// Ids differ across chains and endpoints for otherwise identical intents (no cross-route collision).
    function testFuzz_RT3_refuted_idDomainSeparation(uint256 nonce, address a, address b) public view {
        vm.assume(a != b);
        XChain.Intent memory it;
        it.srcChainId = L2_CHAIN;
        it.dstChainId = L1_CHAIN;
        it.srcEndpoint = a;
        it.dstEndpoint = address(l1);
        it.nonce = nonce;
        bytes32 x = l2.intentIdOf(it);
        it.srcEndpoint = b;
        assertTrue(x != l2.intentIdOf(it));
        it.srcEndpoint = a;
        it.srcChainId = L1_CHAIN;
        it.dstChainId = L2_CHAIN;
        assertTrue(x != l2.intentIdOf(it));
    }

    /// Dust: at 10 bps an amount under 1,000 base units pays no fee (rounding down). Info: caps and gas make it
    /// pointless; the depositor still gets nothing extra.
    function test_RT3_info_dustRoundsFeeToZero() public {
        (, XChain.Intent memory it) = _open(l2, user, _params(address(0), 999, address(0), 1));
        assertEq(it.feeAmount, 0);
        assertEq(it.inputAmount, 999);
    }
}
