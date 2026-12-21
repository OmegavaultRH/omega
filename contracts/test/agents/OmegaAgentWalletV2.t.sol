// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {OmegaAgentWalletV2 as W} from "../../src/agents/OmegaAgentWalletV2.sol";
import {OmegaAgentWalletFactoryV2} from "../../src/agents/OmegaAgentWalletFactoryV2.sol";
import {MQuote, MockSwapRouter} from "./AgentWalletMocks.sol";
import {MockSpokePool, MockPrivacyPool, MaliciousTargetV2, ContractOwner} from "./AgentWalletV2Mocks.sol";

contract AgentWalletV2Base is Test {
    address internal owner = makeAddr("owner");
    address internal agent = makeAddr("agent");
    address internal attacker = makeAddr("attacker");
    address internal friend = makeAddr("friend");
    MockERC20 internal usd;
    MockERC20 internal omega;
    MockERC20 internal junk; // never capped
    MockSwapRouter internal router;
    MockSpokePool internal spoke;
    MockPrivacyPool internal ethPool;
    MockPrivacyPool internal usdPool;
    OmegaAgentWalletFactoryV2 internal factory;
    W internal w;

    uint128 internal constant ETH_TX = 1 ether;
    uint128 internal constant ETH_DAY = 3 ether;
    uint128 internal constant USD_TX = 100e6;
    uint128 internal constant USD_DAY = 250e6;
    uint256 internal constant T0 = 1_800_000_000; // a multiple of the 2-hour bucket of a 1-day period
    uint256 internal constant NOTE_A = 0xA11CE;
    uint256 internal constant NOTE_B = 0xB0B;

    function setUp() public virtual {
        vm.warp(T0);
        usd = new MockERC20("USD", "USD", 6);
        omega = new MockERC20("Omega", "OMEGA", 18);
        junk = new MockERC20("Junk", "JUNK", 18);
        router = new MockSwapRouter();
        spoke = new MockSpokePool();
        ethPool = new MockPrivacyPool(address(0));
        usdPool = new MockPrivacyPool(address(usd));
        factory = new OmegaAgentWalletFactoryV2();
        w = W(payable(factory.createWallet(owner, bytes32("s1"), _policy())));
        vm.deal(address(w), 10 ether);
        usd.mint(address(w), 1_000e6);
        junk.mint(address(w), 1_000e18);
    }

    function _c(uint8 kind, bool inTuple, uint8 arg, uint8 field) internal pure returns (W.Check memory) {
        return W.Check(kind, inTuple, arg, field);
    }

    function _rule1(address t, bytes4 s, W.Check memory a) internal pure returns (W.Rule memory r) {
        r.target = t;
        r.selector = s;
        r.checks = new W.Check[](1);
        r.checks[0] = a;
    }

    /// depositor (arg 0) = the wallet, recipient (arg 1) = an allowlisted recipient, message (arg 11) empty.
    function _spokeRule(bytes4 s) internal view returns (W.Rule memory r) {
        r.target = address(spoke);
        r.selector = s;
        r.checks = new W.Check[](3);
        r.checks[0] = _c(1, false, 0, 0);
        r.checks[1] = _c(3, false, 1, 0);
        r.checks[2] = _c(5, true, 11, 0);
    }

    function _policy() internal view returns (W.Policy memory p) {
        p.agents = new W.AgentConfig[](1);
        p.agents[0] = W.AgentConfig(agent, uint64(block.timestamp + 30 days));
        p.caps = new W.CapConfig[](2);
        p.caps[0] = W.CapConfig(address(0), ETH_TX, ETH_DAY, 1 days);
        p.caps[1] = W.CapConfig(address(usd), USD_TX, USD_DAY, 1 days);
        p.rules = new W.Rule[](5);
        p.rules[0] = _rule1(address(router), MockSwapRouter.swap.selector, _c(1, true, 0, 8));
        p.rules[1] = _spokeRule(bytes4(0x7b939232));
        p.rules[2] = _spokeRule(bytes4(0xad5425c6));
        p.rules[3] = _rule1(address(ethPool), MockPrivacyPool.deposit.selector, _c(4, false, 2, 0));
        p.rules[4] = _rule1(address(usdPool), MockPrivacyPool.deposit.selector, _c(4, false, 2, 0));
        p.spenders = new address[](3);
        p.spenders[0] = address(router);
        p.spenders[1] = address(spoke);
        p.spenders[2] = address(usdPool);
        p.recipients = new address[](1);
        p.recipients[0] = owner;
        p.notes = new uint256[](2);
        p.notes[0] = NOTE_A;
        p.notes[1] = NOTE_B;
    }

    function _q(address tIn, address tOut, uint256 amt, address to) internal view returns (MQuote memory q) {
        q.user = address(w);
        q.tokenIn = tIn;
        q.tokenOut = tOut;
        q.amountIn = amt;
        q.legs = new bytes[](1);
        q.legs[0] = hex"0102";
        q.minAmountOut = 1;
        q.recipient = to;
        q.deadline = uint64(block.timestamp + 600);
    }

    function _ethSwapCall(uint256 amt) internal view returns (W.Call memory c) {
        c = W.Call(
            address(router),
            amt,
            abi.encodeCall(MockSwapRouter.swap, (_q(address(0), address(omega), amt, address(w)), ""))
        );
    }

    function _one(W.Call memory c) internal pure returns (W.Call[] memory cs) {
        cs = new W.Call[](1);
        cs[0] = c;
    }

    function _two(W.Call memory a, W.Call memory b) internal pure returns (W.Call[] memory cs) {
        cs = new W.Call[](2);
        cs[0] = a;
        cs[1] = b;
    }

    function _usdSwap(uint256 approveAmt, uint256 amt, address to) internal view returns (W.Call[] memory) {
        return _two(
            W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(router), approveAmt))),
            W.Call(
                address(router), 0, abi.encodeCall(MockSwapRouter.swap, (_q(address(usd), address(omega), amt, to), ""))
            )
        );
    }

    /// depositV3(depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId,
    /// exclusiveRelayer, quoteTimestamp, fillDeadline, exclusivityDeadline, message), ABI-encoded by hand.
    function _depositV3(address depositor, address recipient, address token, uint256 amt, bytes memory message)
        internal
        view
        returns (bytes memory)
    {
        return _spokeCall(
            0x7b939232, bytes32(uint256(uint160(depositor))), bytes32(uint256(uint160(recipient))), token, amt, message
        );
    }

    function _spokeCall(
        bytes4 sel,
        bytes32 depositor,
        bytes32 recipient,
        address token,
        uint256 amt,
        bytes memory message
    ) internal view returns (bytes memory) {
        bytes memory head = abi.encode(depositor, recipient, token, address(0xD0), amt, amt);
        bytes memory tail = abi.encode(
            uint256(4663),
            address(0),
            uint32(block.timestamp),
            uint32(block.timestamp + 1 hours),
            uint32(0),
            uint256(12 * 32)
        );
        return
            bytes.concat(
                sel, head, tail, abi.encode(message.length), message, new bytes((32 - message.length % 32) % 32)
            );
    }

    function _exec(W.Call[] memory cs) internal {
        vm.prank(agent);
        w.execute(cs);
    }

    function _sendEth(uint256 amt) internal returns (bool ok) {
        vm.prank(agent);
        (ok,) = address(w).call(abi.encodeCall(W.execute, (_one(W.Call(owner, amt, "")))));
    }
}

contract OmegaAgentWalletV2Test is AgentWalletV2Base {
    // ------------------------------------------------------------------------------------------------ happy paths (as v1)
    function test_ethSwapWithinCap() public {
        _exec(_one(_ethSwapCall(0.5 ether)));
        assertEq(address(w).balance, 9.5 ether);
        assertEq(omega.balanceOf(address(w)), 1 ether);
        (uint256 perTx, uint256 inWindow, uint64 rel) = w.remaining(address(0));
        assertEq(inWindow, 2.5 ether);
        assertEq(perTx, 1 ether);
        assertEq(rel, T0 + 13 * 2 hours, "released when its bucket leaves the 13-bucket window");
    }

    function test_tokenSwapApproveExactInOneBatch() public {
        _exec(_usdSwap(50e6, 50e6, address(w)));
        assertEq(usd.balanceOf(address(w)), 950e6);
        assertEq(usd.allowance(address(w), address(router)), 0);
        (, uint256 left,) = w.remaining(address(usd));
        assertEq(left, 200e6);
    }

    function test_plainEthAndTransferToRecipient() public {
        _exec(
            _two(
                W.Call(owner, 0.2 ether, ""), W.Call(address(usd), 0, abi.encodeCall(MockERC20.transfer, (owner, 10e6)))
            )
        );
        assertEq(owner.balance, 0.2 ether);
        assertEq(usd.balanceOf(owner), 10e6);
    }

    // ------------------------------------------------------------------------------------------------ rolling limit
    /// v1's fixed window let 2 x perPeriod leave around a window boundary; v2 refuses everything until the first
    /// spend's bucket has left the window.
    function test_rolling_noDoubleSpendAcrossBoundary() public {
        vm.warp(T0 + 1 days - 1);
        for (uint256 i = 0; i < 3; ++i) assertTrue(_sendEth(1 ether));
        assertFalse(_sendEth(1), "cap used");
        vm.warp(T0 + 1 days + 1); // a v1 window would have reset here
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(0), 1, 0));
        w.execute(_one(W.Call(owner, 1, "")));
        // spends at T0 + 1 day - 1 fall in bucket (T0 + 22 h) / 2 h; they stop counting 13 buckets later
        uint256 release = T0 + 22 hours + 13 * 2 hours;
        (,, uint64 rel) = w.remaining(address(0));
        assertEq(rel, release);
        vm.warp(release - 1);
        assertFalse(_sendEth(1));
        vm.warp(release);
        assertTrue(_sendEth(1 ether));
        // never more than perPeriod within any period: from T0 + 1 day - 1, 3 ETH; the next 1 ETH came > 1 day later
        assertGt(release - (T0 + 1 days - 1), 1 days);
    }

    function test_rolling_partialRelease() public {
        assertTrue(_sendEth(1 ether)); // bucket T0
        vm.warp(T0 + 10 hours);
        assertTrue(_sendEth(1 ether)); // bucket T0 + 10h
        vm.warp(T0 + 20 hours);
        assertTrue(_sendEth(1 ether)); // bucket T0 + 20h
        vm.warp(T0 + 26 hours - 1);
        assertFalse(_sendEth(1));
        vm.warp(T0 + 26 hours); // the T0 bucket left
        (, uint256 left, uint64 rel) = w.remaining(address(0));
        assertEq(left, 1 ether);
        assertEq(rel, T0 + 10 hours + 26 hours);
        assertTrue(_sendEth(1 ether));
        assertFalse(_sendEth(1));
    }

    function test_rolling_changeAmountsKeepsSpend_changePeriodCarries() public {
        assertTrue(_sendEth(1 ether));
        assertTrue(_sendEth(1 ether));
        vm.prank(owner);
        w.setCap(address(0), 1 ether, 2.5 ether, 1 days);
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, 0.5 ether, "lowering the cap keeps what was spent");
        vm.warp(T0 + 5 hours);
        vm.prank(owner);
        w.setCap(address(0), 1 ether, 3 ether, 7 days);
        (, left,) = w.remaining(address(0));
        assertEq(left, 1 ether, "a period change carries the 2 ETH spent");
        vm.warp(T0 + 5 hours + 7 days);
        (, left,) = w.remaining(address(0));
        assertEq(left, 1 ether, "the carried spend counts for a full new window");
        vm.warp(T0 + 5 hours + 7 days + 14 hours + 1);
        (, left,) = w.remaining(address(0));
        assertEq(left, 3 ether);
    }

    function test_rolling_resetAndRemoveClear() public {
        assertTrue(_sendEth(1 ether));
        vm.prank(owner);
        w.resetWindow(address(0));
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, ETH_DAY);
        _exec(_usdSwap(100e6, 100e6, address(w)));
        vm.startPrank(owner);
        w.removeCap(address(usd));
        w.setCap(address(usd), USD_TX, USD_DAY, 1 days);
        vm.stopPrank();
        (, left,) = w.remaining(address(usd));
        assertEq(left, USD_DAY);
    }

    function test_overTxCapEth() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 1.5 ether, ETH_TX));
        w.execute(_one(_ethSwapCall(1.5 ether)));
    }

    function test_batchIsOneTransactionForTheTxCap() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 1.2 ether, ETH_TX));
        w.execute(_two(_ethSwapCall(0.6 ether), _ethSwapCall(0.6 ether)));
    }

    function test_uncappedEthIsFrozenForAgents() public {
        vm.prank(owner);
        w.removeCap(address(0));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 1, 0));
        w.execute(_one(W.Call(owner, 1, "")));
    }

    function test_feeOnTransferMeasuredByBalance() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        fot.mint(address(w), 1000e18);
        vm.prank(owner);
        w.setCap(address(fot), 10e18, 10e18, 1 days);
        _exec(_one(W.Call(address(fot), 0, abi.encodeCall(MockERC20.transfer, (owner, 10e18)))));
        vm.prank(agent);
        vm.expectRevert();
        w.execute(_one(W.Call(address(fot), 0, abi.encodeCall(MockERC20.transfer, (owner, 1)))));
    }

    // ------------------------------------------------------------------------------------------------ proposals
    function _propose(W.Call[] memory cs, uint64 exp) internal returns (bytes32 h) {
        vm.prank(agent);
        h = w.propose(cs, exp);
    }

    function test_proposal_overCapApprovedOnce() public {
        W.Call[] memory cs = _one(W.Call(owner, 5 ether, ""));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 5 ether, ETH_TX));
        w.execute(cs);

        uint64 exp = uint64(block.timestamp + 1 days);
        vm.recordLogs();
        bytes32 h = _propose(cs, exp);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], W.Proposed.selector);
        assertEq(logs[0].topics[1], h);
        (uint64 id, uint64 e, W.Call[] memory evCalls) = abi.decode(logs[0].data, (uint64, uint64, W.Call[]));
        assertEq(id, 1);
        assertEq(e, exp);
        assertEq(keccak256(abi.encode(evCalls)), keccak256(abi.encode(cs)), "the event carries the exact calls");
        assertEq(h, keccak256(abi.encode(block.chainid, address(w), uint64(1), cs)));
        (address pa, uint64 pe, uint8 st, uint64 pid) = w.proposals(h);
        assertEq(pa, agent);
        assertEq(pe, exp);
        assertEq(st, 1);
        assertEq(pid, 1);

        // only the owner approves
        vm.prank(agent);
        vm.expectRevert(W.NotOwner.selector);
        w.approveProposal(h, cs);
        // other calls under the same hash: refused
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalMismatch.selector, h));
        w.approveProposal(h, _one(W.Call(owner, 6 ether, "")));

        vm.prank(owner);
        w.approveProposal(h, cs);
        assertEq(owner.balance, 5 ether);
        (,, st,) = w.proposals(h);
        assertEq(st, 2);
        // nothing charged against the agent's caps
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, ETH_DAY);
        // no replay
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalNotPending.selector, h));
        w.approveProposal(h, cs);
        // the same calls proposed again get a new hash
        bytes32 h2 = _propose(cs, exp);
        assertTrue(h2 != h);
    }

    function test_proposal_expiryRejectCancel() public {
        W.Call[] memory cs = _one(W.Call(owner, 5 ether, ""));
        vm.prank(agent);
        vm.expectRevert(W.BadExpiry.selector);
        w.propose(cs, uint64(block.timestamp));
        vm.prank(agent);
        vm.expectRevert(W.BadExpiry.selector);
        w.propose(cs, uint64(block.timestamp + 7 days + 1));

        bytes32 h = _propose(cs, uint64(block.timestamp + 1 hours));
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalExpired.selector, h, uint64(T0 + 1 hours)));
        w.approveProposal(h, cs);

        bytes32 h2 = _propose(cs, uint64(block.timestamp + 1 hours));
        vm.prank(attacker);
        vm.expectRevert(W.NotOwner.selector);
        w.rejectProposal(h2);
        vm.prank(owner);
        w.rejectProposal(h2);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalNotPending.selector, h2));
        w.approveProposal(h2, cs);

        bytes32 h3 = _propose(cs, uint64(block.timestamp + 1 hours));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, attacker));
        w.cancelProposal(h3);
        vm.prank(agent);
        w.cancelProposal(h3);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalNotPending.selector, h3));
        w.approveProposal(h3, cs);
        assertEq(owner.balance, 0);
    }

    function test_proposal_policyStillApplies() public {
        // a call outside the policy cannot even be proposed
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, attacker));
        w.propose(_one(W.Call(attacker, 5 ether, "")), uint64(block.timestamp + 1 hours));
        vm.prank(agent);
        vm.expectRevert(W.SelfCall.selector);
        w.propose(_one(W.Call(address(w), 0, abi.encodeCall(W.setPaused, (false)))), uint64(block.timestamp + 1 hours));
        // an allowance left behind fails the approved batch too
        W.Call[] memory cs = _usdSwap(600e6, 500e6, address(w));
        bytes32 h = _propose(cs, uint64(block.timestamp + 1 hours));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.AllowanceLeft.selector, address(usd), address(router), 100e6));
        w.approveProposal(h, cs);
        // a policy change between proposal and approval is applied at approval
        W.Call[] memory cs2 = _one(W.Call(owner, 5 ether, ""));
        bytes32 h2 = _propose(cs2, uint64(block.timestamp + 1 hours));
        vm.startPrank(owner);
        w.setRecipient(owner, false);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, owner));
        w.approveProposal(h2, cs2);
        vm.stopPrank();
    }

    function test_proposal_refusedWhenPausedExpiredOrNotAgent() public {
        W.Call[] memory cs = _one(W.Call(owner, 5 ether, ""));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, attacker));
        w.propose(cs, uint64(block.timestamp + 1 hours));
        vm.prank(owner);
        w.setPaused(true);
        vm.prank(agent);
        vm.expectRevert(W.WalletPaused.selector);
        w.propose(cs, uint64(block.timestamp + 1 hours));
    }

    function test_proposal_reentrancyRefused() public {
        MaliciousTargetV2 m = new MaliciousTargetV2();
        m.set(w, 6);
        vm.prank(owner);
        w.setRule(_rule0(address(m), MaliciousTargetV2.poke.selector));
        W.Call[] memory cs = _one(W.Call(address(m), 0, abi.encodeCall(MaliciousTargetV2.poke, (address(0), 0))));
        bytes32 h = _propose(cs, uint64(block.timestamp + 1 hours));
        // the target is not the owner, so it gets NotOwner; with the owner itself reentrancy is refused
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.NotOwner.selector)));
        w.approveProposal(h, cs);
    }

    function test_proposal_byContractOwnerReentrancy() public {
        // the owner is a contract that is also an allowlisted target: called from inside an approved batch, it tries to
        // approve another proposal (it IS the owner, so only the reentrancy lock stops it)
        ContractOwner co = new ContractOwner();
        W w2 = W(payable(factory.createWallet(address(co), bytes32("co"), _policy())));
        co.call(address(w2), 0, abi.encodeCall(W.setRule, (_rule0(address(co), ContractOwner.call.selector))));
        co.setOpen(true);
        W.Call[] memory other = _one(W.Call(owner, 1, ""));
        vm.prank(agent);
        bytes32 hOther = w2.propose(other, uint64(block.timestamp + 1 hours));
        bytes memory inner = abi.encodeCall(W.approveProposal, (hOther, other));
        W.Call[] memory cs = _one(W.Call(address(co), 0, abi.encodeCall(ContractOwner.call, (address(w2), 0, inner))));
        vm.prank(agent);
        bytes32 h = w2.propose(cs, uint64(block.timestamp + 1 hours));
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.Reentrancy.selector)));
        co.call(address(w2), 0, abi.encodeCall(W.approveProposal, (h, cs)));
        (,, uint8 st,) = w2.proposals(hOther);
        assertEq(st, 1);
    }

    function _rule0(address t, bytes4 s) internal pure returns (W.Rule memory r) {
        r.target = t;
        r.selector = s;
        r.checks = new W.Check[](0);
    }

    // ------------------------------------------------------------------------------------------------ Across SpokePool direct deposit
    function test_spoke_depositV3ToRecipient() public {
        _exec(
            _two(
                W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(spoke), 80e6))),
                W.Call(address(spoke), 0, _depositV3(address(w), owner, address(usd), 80e6, ""))
            )
        );
        assertEq(usd.balanceOf(address(spoke)), 80e6);
        assertEq(spoke.lastDepositor(), address(w));
        assertEq(spoke.lastRecipient(), owner);
        // native ETH: value = inputAmount, charged against the ETH cap
        _exec(_one(W.Call(address(spoke), 0.5 ether, _depositV3(address(w), owner, address(0xEE), 0.5 ether, ""))));
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, 2.5 ether);
    }

    function test_spoke_bytes32Deposit() public {
        bytes memory d = _spokeCall(
            0xad5425c6, bytes32(uint256(uint160(address(w)))), bytes32(uint256(uint160(owner))), address(usd), 10e6, ""
        );
        _exec(
            _two(
                W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(spoke), 10e6))),
                W.Call(address(spoke), 0, d)
            )
        );
        assertEq(spoke.lastRecipient(), owner);
        // a non-address bytes32 recipient (upper bits set) is refused
        bytes memory bad = bytes.concat(d);
        bad[4 + 32] = 0x01;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 1));
        w.execute(
            _two(
                W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(spoke), 10e6))),
                W.Call(address(spoke), 0, bad)
            )
        );
    }

    function test_spoke_refusals() public {
        W.Call memory ap = W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(spoke), 10e6)));
        // recipient not allowlisted
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, attacker));
        w.execute(_two(ap, W.Call(address(spoke), 0, _depositV3(address(w), attacker, address(usd), 10e6, ""))));
        // recipient = the wallet itself (its address on another chain belongs to nobody): refused by LISTED
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, address(w)));
        w.execute(_two(ap, W.Call(address(spoke), 0, _depositV3(address(w), address(w), address(usd), 10e6, ""))));
        // depositor (refund address) not the wallet
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, attacker));
        w.execute(_two(ap, W.Call(address(spoke), 0, _depositV3(attacker, owner, address(usd), 10e6, ""))));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, owner));
        w.execute(_two(ap, W.Call(address(spoke), 0, _depositV3(owner, owner, address(usd), 10e6, ""))));
        // a message (a handler could forward the output anywhere)
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NotZero.selector, 1));
        w.execute(_two(ap, W.Call(address(spoke), 0, _depositV3(address(w), owner, address(usd), 10e6, hex"01"))));
        // a message offset pointing past the end
        bytes memory far = _depositV3(address(w), owner, address(usd), 10e6, "");
        far[4 + 11 * 32 + 30] = 0xff;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 1));
        w.execute(_two(ap, W.Call(address(spoke), 0, far)));
        // over the cap
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 1.5 ether, ETH_TX));
        w.execute(_one(W.Call(address(spoke), 1.5 ether, _depositV3(address(w), owner, address(0xEE), 1.5 ether, ""))));
    }

    // ------------------------------------------------------------------------------------------------ privacy pools
    function test_privacy_depositsWithOwnerNotes() public {
        _exec(
            _one(
                W.Call(
                    address(ethPool),
                    0.5 ether,
                    abi.encodeCall(MockPrivacyPool.deposit, (address(0), 0.5 ether, NOTE_A))
                )
            )
        );
        assertTrue(ethPool.used(NOTE_A));
        assertEq(ethPool.depositorOf(NOTE_A), address(w), "ragequit goes back to the wallet");
        assertFalse(w.isNote(NOTE_A), "used up");
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, 2.5 ether, "a pool deposit is a spend");
        // the same note again: refused by the wallet before the pool sees it
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NoteNotAllowed.selector, 0, NOTE_A));
        w.execute(
            _one(
                W.Call(
                    address(ethPool),
                    0.1 ether,
                    abi.encodeCall(MockPrivacyPool.deposit, (address(0), 0.1 ether, NOTE_A))
                )
            )
        );
        // a note the agent made up (it would know the secret and could withdraw anywhere): refused
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NoteNotAllowed.selector, 0, 123));
        w.execute(
            _one(
                W.Call(
                    address(ethPool), 0.1 ether, abi.encodeCall(MockPrivacyPool.deposit, (address(0), 0.1 ether, 123))
                )
            )
        );
        // ERC-20 pool: approve exact + deposit
        _exec(
            _two(
                W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(usdPool), 100e6))),
                W.Call(address(usdPool), 0, abi.encodeCall(MockPrivacyPool.deposit, (address(usd), 100e6, NOTE_B)))
            )
        );
        (, left,) = w.remaining(address(usd));
        assertEq(left, 150e6);
        // over the cap with a fresh note
        uint256[] memory ns = new uint256[](1);
        ns[0] = 77;
        vm.prank(owner);
        w.setNotes(ns, true);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 2 ether, ETH_TX));
        w.execute(
            _one(W.Call(address(ethPool), 2 ether, abi.encodeCall(MockPrivacyPool.deposit, (address(0), 2 ether, 77))))
        );
        assertTrue(w.isNote(77), "a failed batch does not use the note");
        // two deposits with the same note in one batch
        W.Call memory d77 =
            W.Call(address(ethPool), 0.1 ether, abi.encodeCall(MockPrivacyPool.deposit, (address(0), 0.1 ether, 77)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NoteNotAllowed.selector, 1, 77));
        w.execute(_two(d77, d77));
        // the owner can take a note back
        vm.prank(owner);
        w.setNotes(ns, false);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NoteNotAllowed.selector, 0, 77));
        w.execute(_one(d77));
    }

    function test_privacy_noteUsedByApprovedProposal() public {
        W.Call[] memory cs = _one(
            W.Call(address(ethPool), 2 ether, abi.encodeCall(MockPrivacyPool.deposit, (address(0), 2 ether, NOTE_A)))
        );
        vm.prank(agent);
        bytes32 h = w.propose(cs, uint64(block.timestamp + 1 hours));
        assertTrue(w.isNote(NOTE_A), "proposing does not use the note");
        vm.prank(owner);
        w.approveProposal(h, cs);
        assertFalse(w.isNote(NOTE_A));
        assertEq(address(ethPool).balance, 2 ether);
    }

    // ------------------------------------------------------------------------------------------------ policy cannot be changed by the agent (as v1)
    function test_agentCannotCallWallet() public {
        vm.prank(agent);
        vm.expectRevert(W.SelfCall.selector);
        w.execute(
            _one(
                W.Call(
                    address(w), 0, abi.encodeCall(W.setCap, (address(0), type(uint128).max, type(uint128).max, 1 days))
                )
            )
        );
    }

    function test_agentCannotCallOwnerFunctions() public {
        vm.startPrank(agent);
        vm.expectRevert(W.NotOwner.selector);
        w.setCap(address(0), type(uint128).max, type(uint128).max, 1 days);
        vm.expectRevert(W.NotOwner.selector);
        w.setAgent(agent, type(uint64).max);
        vm.expectRevert(W.NotOwner.selector);
        w.withdraw(address(0), agent, 1);
        vm.expectRevert(W.NotOwner.selector);
        w.ownerExecute(agent, 1, "");
        vm.expectRevert(W.NotOwner.selector);
        w.transferOwnership(agent);
        vm.expectRevert(W.NotOwner.selector);
        w.acceptOwnership();
        vm.expectRevert(W.NotOwner.selector);
        w.setPaused(false);
        vm.expectRevert(W.NotOwner.selector);
        w.setNotes(new uint256[](0), true);
        vm.expectRevert(W.NotOwner.selector);
        w.resetWindow(address(0));
        vm.expectRevert(W.NotOwner.selector);
        w.initialize(_policy());
        vm.stopPrank();
    }

    function test_initializeOnlyOnceOnlyCreator() public {
        vm.expectRevert(W.NotOwner.selector);
        w.initialize(_policy()); // this test contract is not the creator (the factory is), and it was used up
        vm.prank(address(factory));
        vm.expectRevert(W.NotOwner.selector);
        w.initialize(_policy());
        // a wallet created directly: its creator initializes once
        W d = new W(owner);
        d.initialize(_policy());
        vm.expectRevert(W.NotOwner.selector);
        d.initialize(_policy());
    }

    function test_unknownCallRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallNotAllowed.selector, 0, address(junk), MockERC20.mint.selector));
        w.execute(_one(W.Call(address(junk), 0, abi.encodeCall(MockERC20.mint, (agent, 1)))));
    }

    // ------------------------------------------------------------------------------------------------ approvals (as v1)
    function test_approveToStrangerRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.SpenderNotAllowed.selector, 0, attacker));
        w.execute(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (attacker, 1)))));
    }

    function test_leftoverAllowanceRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AllowanceLeft.selector, address(usd), address(router), 10e6));
        w.execute(_usdSwap(60e6, 50e6, address(w)));
    }

    function test_approveUncappedTokenRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AssetNotCapped.selector, 0, address(junk)));
        w.execute(_one(W.Call(address(junk), 0, abi.encodeCall(MockERC20.approve, (address(router), 1)))));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AssetNotCapped.selector, 0, address(junk)));
        w.execute(_one(W.Call(address(junk), 0, abi.encodeCall(MockERC20.transfer, (owner, 1)))));
    }

    function test_maliciousRouterPullsMoreThanCap() public {
        router.setPullExtra(60e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(usd), 110e6, USD_TX));
        w.execute(_usdSwap(110e6, 50e6, address(w)));
    }

    function test_swapOutputMustComeBack() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, attacker));
        w.execute(_usdSwap(50e6, 50e6, attacker));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, owner));
        w.execute(_usdSwap(50e6, 50e6, owner));
    }

    function test_dirtyOrShortCalldataRefused() public {
        bytes memory good =
            abi.encodeCall(MockSwapRouter.swap, (_q(address(0), address(omega), 0.1 ether, address(w)), ""));
        bytes memory dirty = bytes.concat(good);
        dirty[4 + 0x40 + 8 * 32] = 0x01;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 0));
        w.execute(_one(W.Call(address(router), 0.1 ether, dirty)));
        bytes memory far = bytes.concat(good);
        far[35] = 0xff;
        far[34] = 0xff;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 0));
        w.execute(_one(W.Call(address(router), 0.1 ether, far)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 0));
        w.execute(_one(W.Call(address(router), 0, hex"aabb")));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 0));
        w.execute(_one(W.Call(address(usd), 0, bytes.concat(abi.encodeCall(MockERC20.transfer, (owner, 1)), hex"00"))));
        // a tuple offset near 2^256 cannot wrap around
        bytes memory huge = bytes.concat(good);
        for (uint256 i = 4; i < 36; ++i) huge[i] = 0xff;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 0));
        w.execute(_one(W.Call(address(router), 0.1 ether, huge)));
    }

    function test_valueOnApproveRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.ValueNotAllowed.selector, 0));
        w.execute(_one(W.Call(address(usd), 1, abi.encodeCall(MockERC20.approve, (address(router), 0)))));
    }

    // ------------------------------------------------------------------------------------------------ reentrancy and malicious targets (as v1)
    function _mal(uint8 mode) internal returns (MaliciousTargetV2 m) {
        m = new MaliciousTargetV2();
        m.set(w, mode);
        vm.prank(owner);
        w.setRule(_rule0(address(m), MaliciousTargetV2.poke.selector));
    }

    function test_reenterExecute() public {
        MaliciousTargetV2 m = _mal(1);
        vm.prank(owner);
        w.setAgent(address(m), uint64(block.timestamp + 1 days));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.Reentrancy.selector)));
        w.execute(_one(W.Call(address(m), 0, abi.encodeCall(MaliciousTargetV2.poke, (address(0), 0)))));
    }

    function test_targetCannotUseOwnerFunctions() public {
        MaliciousTargetV2 m2 = _mal(2);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.NotOwner.selector)));
        w.execute(_one(W.Call(address(m2), 0, abi.encodeCall(MaliciousTargetV2.poke, (address(0), 0)))));
        MaliciousTargetV2 m3 = _mal(3);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.NotOwner.selector)));
        w.execute(_one(W.Call(address(m3), 0, abi.encodeCall(MaliciousTargetV2.poke, (address(0), 0)))));
    }

    function test_ethReturnedInBatchIsNetted() public {
        MaliciousTargetV2 m = _mal(4);
        _exec(_one(W.Call(address(m), 1 ether, abi.encodeCall(MaliciousTargetV2.poke, (address(0), 0)))));
        assertEq(address(w).balance, 10 ether);
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, ETH_DAY);
    }

    function test_approveThenPullLaterImpossible() public {
        MaliciousTargetV2 m = _mal(5);
        vm.prank(owner);
        w.setSpender(address(m), true);
        W.Call[] memory cs = _two(
            W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(m), 1000e6))),
            W.Call(address(m), 0, abi.encodeCall(MaliciousTargetV2.poke, (address(usd), 1000e6)))
        );
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(usd), 1000e6, USD_TX));
        w.execute(cs);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AllowanceLeft.selector, address(usd), address(m), 1000e6));
        w.execute(_one(cs[0]));
    }

    // ------------------------------------------------------------------------------------------------ expiry, revoke, pause, owner (as v1)
    function test_expiredAgentRefused() public {
        vm.warp(block.timestamp + 30 days + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AgentExpired.selector, agent, uint64(T0 + 30 days)));
        w.execute(_one(_ethSwapCall(0.1 ether)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AgentExpired.selector, agent, uint64(T0 + 30 days)));
        w.propose(_one(_ethSwapCall(0.1 ether)), uint64(block.timestamp + 1 hours));
    }

    function test_revokedAgentRefused() public {
        vm.prank(owner);
        w.revokeAgent(agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, agent));
        w.execute(_one(_ethSwapCall(0.1 ether)));
    }

    function test_pauseStopsAgentsOwnerStillWithdraws() public {
        vm.prank(owner);
        w.setPaused(true);
        vm.prank(agent);
        vm.expectRevert(W.WalletPaused.selector);
        w.execute(_one(_ethSwapCall(0.1 ether)));
        vm.startPrank(owner);
        w.withdraw(address(0), owner, 10 ether);
        w.withdraw(address(usd), owner, 1_000e6);
        w.withdraw(address(junk), owner, 1_000e18);
        vm.stopPrank();
        assertEq(owner.balance, 10 ether);
        assertEq(junk.balanceOf(owner), 1_000e18);
    }

    function test_ownerExecuteAndOwnershipTransfer() public {
        vm.prank(owner);
        w.ownerExecute(address(usd), 0, abi.encodeCall(MockERC20.transfer, (friend, 5e6)));
        assertEq(usd.balanceOf(friend), 5e6);
        vm.prank(owner);
        w.transferOwnership(friend);
        assertEq(w.owner(), owner);
        vm.prank(friend);
        w.acceptOwnership();
        assertEq(w.owner(), friend);
        vm.prank(owner);
        vm.expectRevert(W.NotOwner.selector);
        w.withdraw(address(0), owner, 1);
    }

    /// The owner can be any contract that makes plain calls (a Safe, an Omega vault through its EXECUTE action).
    function test_contractOwner_pausesWithdrawsAccepts() public {
        ContractOwner co = new ContractOwner();
        vm.prank(owner);
        w.transferOwnership(address(co));
        co.call(address(w), 0, abi.encodeCall(W.acceptOwnership, ()));
        assertEq(w.owner(), address(co));
        co.call(address(w), 0, abi.encodeCall(W.setPaused, (true)));
        assertTrue(w.paused());
        co.call(address(w), 0, abi.encodeCall(W.withdraw, (address(0), address(co), 1 ether)));
        assertEq(address(co).balance, 1 ether);
    }

    function test_policyViewsAndLimits() public view {
        (address[] memory a, uint64[] memory u) = w.agents();
        assertEq(a.length, 1);
        assertEq(a[0], agent);
        assertGt(u[0], block.timestamp);
        assertEq(w.cappedAssets().length, 1);
        W.Rule[] memory rs = w.rules();
        assertEq(rs.length, 5);
        assertEq(rs[1].target, address(spoke));
        assertEq(rs[1].checks.length, 3);
        assertEq(rs[1].checks[2].kind, 5);
        assertTrue(rs[1].checks[2].inTuple);
        assertEq(rs[1].checks[2].arg, 11);
        assertEq(rs[0].checks[0].field, 8);
        assertTrue(w.isRule(address(ethPool), MockPrivacyPool.deposit.selector));
        assertFalse(w.isRule(address(junk), MockPrivacyPool.deposit.selector));
        assertEq(w.spenders().length, 3);
        assertEq(w.recipients()[0], owner);
        assertTrue(w.isActiveAgent(agent));
        assertTrue(w.isNote(NOTE_A));
    }

    function test_ruleEditAndRemove() public {
        vm.startPrank(owner);
        w.setRule(_rule0(address(spoke), bytes4(0x7b939232))); // replaced: no checks
        assertEq(w.rule(address(spoke), bytes4(0x7b939232)).checks.length, 0);
        assertEq(w.rules().length, 5);
        w.removeRule(address(spoke), bytes4(0x7b939232));
        assertEq(w.rules().length, 4);
        assertFalse(w.isRule(address(spoke), bytes4(0x7b939232)));
        vm.expectRevert(W.BadConfig.selector);
        w.removeRule(address(spoke), bytes4(0x7b939232));
        vm.stopPrank();
    }

    function test_badConfigRefused() public {
        vm.startPrank(owner);
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(_rule0(address(usd), MockERC20.approve.selector));
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(_rule0(address(w), W.setCap.selector));
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(_rule1(address(spoke), 0x12345678, _c(0, false, 0, 0)));
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(_rule1(address(spoke), 0x12345678, _c(6, false, 0, 0)));
        W.Rule memory five;
        five.target = address(spoke);
        five.selector = 0x12345678;
        five.checks = new W.Check[](5);
        for (uint256 i = 0; i < 5; ++i) five.checks[i] = _c(1, false, uint8(i), 0);
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(five);
        vm.expectRevert(W.BadConfig.selector);
        w.setCap(address(usd), 2, 1, 1 days);
        vm.expectRevert(W.BadConfig.selector);
        w.setCap(address(usd), 1, 1, 1 minutes);
        vm.expectRevert(W.BadConfig.selector);
        w.setAgent(agent, uint64(block.timestamp));
        vm.expectRevert(W.BadConfig.selector);
        w.setNotes(new uint256[](1), true); // note 0
        vm.stopPrank();
    }

    // ------------------------------------------------------------------------------------------------ factory
    function test_factoryPredictAndRegistry() public {
        W.Policy memory p = _policy();
        address pred = factory.predictWallet(friend, bytes32("x"), p);
        address got = factory.createWallet(friend, bytes32("x"), p);
        assertEq(pred, got);
        assertTrue(factory.isWallet(got));
        assertEq(W(payable(got)).owner(), friend);
        assertEq(W(payable(got)).rules().length, 5);
        vm.expectRevert(abi.encodeWithSelector(OmegaAgentWalletFactoryV2.AlreadyExists.selector, got));
        factory.createWallet(friend, bytes32("x"), p);
        assertTrue(factory.predictWallet(attacker, bytes32("x"), p) != got);
        // the address binds the policy: another policy, another address
        p.caps[0].perPeriod = 1000 ether;
        p.caps[0].perTx = 1000 ether;
        assertTrue(factory.predictWallet(friend, bytes32("x"), p) != got);
        (bool ok,) = address(factory).staticcall(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
    }

    // ------------------------------------------------------------------------------------------------ gas
    function test_gas() public {
        W.Policy memory p = _policy();
        uint256 g = gasleft();
        factory.createWallet(friend, bytes32("gas"), p);
        uint256 createGas = g - gasleft();
        vm.prank(agent);
        g = gasleft();
        w.execute(_one(_ethSwapCall(0.1 ether)));
        uint256 ethSwap = g - gasleft();
        W.Call[] memory cs = _usdSwap(10e6, 10e6, address(w));
        vm.prank(agent);
        g = gasleft();
        w.execute(cs);
        uint256 tokSwap = g - gasleft();
        W.Call[] memory sp = _two(
            W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(spoke), 10e6))),
            W.Call(address(spoke), 0, _depositV3(address(w), owner, address(usd), 10e6, ""))
        );
        vm.prank(agent);
        g = gasleft();
        w.execute(sp);
        uint256 spokeGas = g - gasleft();
        W.Call[] memory pd = _one(
            W.Call(
                address(ethPool), 0.1 ether, abi.encodeCall(MockPrivacyPool.deposit, (address(0), 0.1 ether, NOTE_A))
            )
        );
        vm.prank(agent);
        g = gasleft();
        w.execute(pd);
        uint256 poolGas = g - gasleft();
        W.Call[] memory big = _one(W.Call(owner, 5 ether, ""));
        vm.prank(agent);
        g = gasleft();
        bytes32 h = w.propose(big, uint64(block.timestamp + 1 hours));
        uint256 proposeGas = g - gasleft();
        vm.prank(owner);
        g = gasleft();
        w.approveProposal(h, big);
        uint256 approveGas = g - gasleft();
        console2.log("AgentWalletV2Gas createWallet (1 agent, 2 caps, 5 rules, 2 notes)", createGas);
        console2.log("AgentWalletV2Gas execute ETH swap (mock venue)", ethSwap);
        console2.log("AgentWalletV2Gas execute approve+token swap (mock venue)", tokSwap);
        console2.log("AgentWalletV2Gas execute approve+SpokePool depositV3 (mock)", spokeGas);
        console2.log("AgentWalletV2Gas execute privacy pool ETH deposit (mock)", poolGas);
        console2.log("AgentWalletV2Gas propose (1 call)", proposeGas);
        console2.log("AgentWalletV2Gas approveProposal (1 call)", approveGas);
        assertLt(createGas, 1 << 23);
        assertLt(ethSwap, 1 << 20);
        assertLt(spokeGas, 1 << 20);
    }

    /// The largest policy the limits allow (8 agents, 16 tokens + ETH, 32 rules with 4 checks, 32 spenders, 32
    /// recipients) plus 32 notes: one creation transaction stays below Base's 2^24 per-transaction gas cap.
    function test_gas_maxPolicyCreateBelow2pow24() public {
        W.Policy memory p;
        p.agents = new W.AgentConfig[](8);
        for (uint256 i = 0; i < 8; ++i) {
            p.agents[i] = W.AgentConfig(address(uint160(0xA000 + i)), uint64(block.timestamp + 1 days));
        }
        p.caps = new W.CapConfig[](17);
        p.caps[0] = W.CapConfig(address(0), 1, 1, 1 days);
        for (uint256 i = 1; i < 17; ++i) p.caps[i] = W.CapConfig(address(new MockERC20("T", "T", 18)), 1, 1, 1 days);
        p.rules = new W.Rule[](32);
        for (uint256 i = 0; i < 32; ++i) {
            p.rules[i].target = address(spoke);
            p.rules[i].selector = bytes4(uint32(0x10000000 + i));
            p.rules[i].checks = new W.Check[](4);
            for (uint256 k = 0; k < 4; ++k) p.rules[i].checks[k] = _c(uint8(1 + k), k == 3, uint8(k), uint8(k));
        }
        p.spenders = new address[](32);
        p.recipients = new address[](32);
        for (uint256 i = 0; i < 32; ++i) {
            p.spenders[i] = address(uint160(0xB000 + i));
            p.recipients[i] = address(uint160(0xC000 + i));
        }
        p.notes = new uint256[](32);
        for (uint256 i = 0; i < 32; ++i) p.notes[i] = i + 1;
        bytes memory cd = abi.encodeCall(OmegaAgentWalletFactoryV2.createWallet, (owner, bytes32("max"), p));
        uint256 nz;
        for (uint256 i; i < cd.length; i++) if (cd[i] != 0) nz++;
        uint256 g = gasleft();
        factory.createWallet(owner, bytes32("max"), p);
        g = g - gasleft() + 21_000 + 16 * nz + 4 * (cd.length - nz);
        console2.log("AgentWalletV2Gas createWallet, largest policy + 32 notes (tx gas)", g);
        assertLt(g, 16_777_216);
    }

    // ------------------------------------------------------------------------------------------------ fuzz
    /// THE rolling guarantee: for any sequence of spends and time gaps, and any period, the ETH that left in any closed
    /// interval of length `period` is at most perPeriod, and no batch moves more than perTx. Checked against a ghost
    /// history of balance changes: the worst interval ends at a spend, so checking [t - period, t] at every spend t
    /// covers every interval.
    function testFuzz_rolling_anyIntervalWithinCap(
        uint32 periodSeed,
        uint96[16] calldata amts,
        uint32[16] calldata gaps
    ) public {
        uint32 period = uint32(bound(periodSeed, 1 hours, 3 days));
        vm.prank(owner);
        w.setCap(address(0), ETH_TX, ETH_DAY, period);
        uint256[] memory ts = new uint256[](16);
        uint256[] memory outs = new uint256[](16);
        uint256 n;
        for (uint256 i = 0; i < 16; ++i) {
            vm.warp(block.timestamp + (gaps[i] % (uint256(period) * 2 / 3 + 1)));
            uint256 amt = bound(uint256(amts[i]), 1, 1.2 ether);
            uint256 b0 = address(w).balance;
            bool ok = _sendEth(amt);
            uint256 out = b0 - address(w).balance;
            if (!ok) {
                assertEq(out, 0);
                continue;
            }
            assertLe(out, ETH_TX);
            ts[n] = block.timestamp;
            outs[n] = out;
            ++n;
            uint256 sum;
            for (uint256 j = 0; j < n; ++j) if (ts[j] + period >= block.timestamp) sum += outs[j];
            assertLe(sum, ETH_DAY, "more than perPeriod left within one period");
        }
    }

    /// Liveness: once 13 buckets have passed since the last spend, the full perPeriod is available again.
    function testFuzz_rolling_fullyReleasedAfterWindow(uint32 periodSeed, uint96 a1, uint32 gap) public {
        uint32 period = uint32(bound(periodSeed, 1 hours, 8 days));
        vm.prank(owner);
        w.setCap(address(0), ETH_TX, ETH_DAY, period);
        vm.warp(block.timestamp + gap % 20 days); // the agent key is valid for 30 days
        assertTrue(_sendEth(bound(uint256(a1), 1, ETH_TX)));
        uint256 width = (uint256(period) + 11) / 12;
        vm.warp((block.timestamp / width + 13) * width);
        (, uint256 left, uint64 rel) = w.remaining(address(0));
        assertEq(left, ETH_DAY);
        assertEq(rel, 0);
        assertLe(
            13 * width, uint256(period) + uint256(period) / 12 + 13, "counted for at most period + period/12 + 13 s"
        );
    }

    function testFuzz_agentCallsToWalletAlwaysRefused(bytes calldata data, uint96 value) public {
        uint64 n = w.policyNonce();
        vm.prank(agent);
        vm.expectRevert(W.SelfCall.selector);
        w.execute(_one(W.Call(address(w), value, data)));
        vm.prank(agent);
        vm.expectRevert(W.SelfCall.selector);
        w.propose(_one(W.Call(address(w), value, data)), uint64(block.timestamp + 1 hours));
        assertEq(w.policyNonce(), n);
    }

    function testFuzz_strangerSpenderRefused(address spender, uint256 amount) public {
        vm.assume(spender != address(router) && spender != address(spoke) && spender != address(usdPool));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.SpenderNotAllowed.selector, 0, spender));
        w.execute(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (spender, amount)))));
    }

    /// Any recipient that is not allowlisted is refused by the SpokePool rule, whatever the other fields.
    function testFuzz_spokeRecipientPinned(address recipient, address depositor, uint256 amt) public {
        vm.assume(recipient != owner);
        amt = bound(amt, 1, 1 ether);
        bytes memory d = _depositV3(depositor, recipient, address(0xEE), amt, "");
        vm.prank(agent);
        vm.expectRevert();
        w.execute(_one(W.Call(address(spoke), amt, d)));
        assertEq(spoke.deposits(), 0);
    }

    /// Any precommitment the owner did not register is refused.
    function testFuzz_privacyNotePinned(uint256 note) public {
        vm.assume(note != NOTE_A && note != NOTE_B);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NoteNotAllowed.selector, 0, note));
        w.execute(
            _one(
                W.Call(
                    address(ethPool), 0.1 ether, abi.encodeCall(MockPrivacyPool.deposit, (address(0), 0.1 ether, note))
                )
            )
        );
    }

    /// A proposal runs only with its exact calls.
    function testFuzz_proposalExactCalls(uint96 v1, uint96 v2) public {
        vm.assume(v1 != v2);
        W.Call[] memory cs = _one(W.Call(owner, v1, ""));
        vm.prank(agent);
        bytes32 h = w.propose(cs, uint64(block.timestamp + 1 hours));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalMismatch.selector, h));
        w.approveProposal(h, _one(W.Call(owner, v2, "")));
    }
}
