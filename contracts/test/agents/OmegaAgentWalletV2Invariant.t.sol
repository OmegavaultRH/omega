// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {OmegaAgentWalletV2 as W} from "../../src/agents/OmegaAgentWalletV2.sol";
import {OmegaAgentWalletFactoryV2} from "../../src/agents/OmegaAgentWalletFactoryV2.sol";
import {MQuote, MockSwapRouter} from "./AgentWalletMocks.sol";
import {MockSpokePool, MockPrivacyPool, MaliciousTargetV2} from "./AgentWalletV2Mocks.sol";
import {MockEip3009} from "./AgentWalletPaymentMocks.sol";

/// Random agent actions (swaps, approvals of any size to any spender, transfers and ETH to anyone, SpokePool deposits
/// with any depositor / recipient / message, privacy-pool deposits with any note, calls to the wallet, a malicious
/// puller, proposals the owner approves, signed x402 payments registered by the agent and settled by anyone at any
/// time before they expire) and time jumps. Ghost history of what left the wallet in each agent batch and each
/// settlement, from balances only, at the time it really left.
contract AgentV2Handler is Test {
    W public w;
    MockERC20 public usd;
    MockERC20 public omega;
    MockSwapRouter public router;
    MaliciousTargetV2 public mal;
    MockSpokePool public spoke;
    MockPrivacyPool public pool;
    address public agent;
    address public owner;
    uint32 public constant PERIOD = 1 days;

    uint256[] public ethT;
    uint256[] public ethOut;
    uint256[] public usdT;
    uint256[] public usdOut;
    uint256 public maxEthInPeriod;
    uint256 public maxUsdInPeriod;
    uint256 public maxEthOutInTx;
    uint256 public maxUsdOutInTx;
    uint256 public successes;
    uint256 public approvedRuns;
    uint256 public poolDeposits;
    uint256 public notesLeft;

    constructor(W w_, MockERC20 u, MockSwapRouter r, MaliciousTargetV2 m, MockSpokePool s, MockPrivacyPool p) {
        w = w_;
        usd = u;
        router = r;
        mal = m;
        spoke = s;
        pool = p;
    }

    function setActors(MockERC20 o, address a, address own, uint256 notes) external {
        omega = o;
        agent = a;
        owner = own;
        notesLeft = notes;
    }

    /// The handler keeps its own clock: the invariant runner does not carry block.timestamp from one call to the next.
    uint256 public now_ = 1_800_000_000;

    modifier clock() {
        vm.warp(now_);
        _;
        now_ = block.timestamp;
    }

    function warp(uint32 s) external clock {
        vm.warp(block.timestamp + (s % 8 hours));
    }

    /// Jump to just before / at a bucket edge (2 h buckets for the 1-day period), where a window that is one bucket
    /// short would leak.
    function warpEdge(uint8 k, bool before) external clock {
        uint256 t = ((block.timestamp / 2 hours) + 1 + (k % 13)) * 2 hours;
        vm.warp(before ? t - 1 : t);
    }

    function swapEth(uint96 amt, bool toSelf) external clock {
        amt = uint96(bound(amt, 0.25 ether, 1.2 ether));
        MQuote memory q = _q(address(0), amt, toSelf ? address(w) : address(0xBEEF));
        _run(_one(W.Call(address(router), amt, abi.encodeCall(MockSwapRouter.swap, (q, "")))));
    }

    function swapUsd(uint96 approveAmt, uint96 amt, uint96 extra) external clock {
        amt = uint96(bound(amt, 1, 400e6));
        approveAmt = uint96(bound(approveAmt, 0, 500e6));
        router.setPullExtra(bound(extra, 0, 50e6));
        W.Call[] memory cs = new W.Call[](2);
        cs[0] = W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(router), approveAmt)));
        cs[1] = W.Call(address(router), 0, abi.encodeCall(MockSwapRouter.swap, (_q(address(usd), amt, address(w)), "")));
        _run(cs);
        router.setPullExtra(0);
    }

    function approveAndPull(uint96 amt, bool pull) external clock {
        amt = uint96(bound(amt, 1, 500e6));
        W.Call[] memory cs = new W.Call[](pull ? 2 : 1);
        cs[0] = W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(mal), amt)));
        if (pull) cs[1] = W.Call(address(mal), 0, abi.encodeCall(MaliciousTargetV2.poke, (address(usd), amt)));
        _run(cs);
        if (usd.allowance(address(w), address(mal)) > 0) revert("allowance outlived the batch");
    }

    function sendEth(uint96 amt, address to, bool toOwner) external clock {
        amt = uint96(bound(amt, 0.25 ether, 1.2 ether));
        _run(_one(W.Call(toOwner || to == address(w) ? owner : to, amt, "")));
    }

    function sendUsd(uint96 amt, address to, bool toOwner) external clock {
        amt = uint96(bound(amt, 25e6, 120e6));
        _run(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.transfer, (toOwner ? owner : to, amt)))));
    }

    /// A direct SpokePool deposit with any depositor / recipient / message, ETH or USD.
    function bridge(uint96 amt, uint8 who, address other, bool native, bool withMessage) external clock {
        address recipient = who % 3 == 0 ? owner : who % 3 == 1 ? address(w) : other;
        address depositor = who % 5 == 0 ? other : address(w);
        bytes memory msg_ = withMessage ? bytes(hex"beef") : bytes("");
        if (native) {
            amt = uint96(bound(amt, 0.25 ether, 1.2 ether));
            _run(_one(W.Call(address(spoke), amt, _dep(depositor, recipient, address(0xEE), amt, msg_))));
        } else {
            amt = uint96(bound(amt, 25e6, 120e6));
            W.Call[] memory cs = new W.Call[](2);
            cs[0] = W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(spoke), amt)));
            cs[1] = W.Call(address(spoke), 0, _dep(depositor, recipient, address(usd), amt, msg_));
            _run(cs);
        }
    }

    /// A privacy-pool deposit with a registered note (1..notes) or any other value.
    function poolDeposit(uint96 amt, uint256 note, bool registered) external clock {
        amt = uint96(bound(amt, 0.25 ether, 1.2 ether));
        if (registered) note = bound(note, 1, 20);
        bool wasNote = w.isNote(note);
        bool ok =
            _run(_one(W.Call(address(pool), amt, abi.encodeCall(MockPrivacyPool.deposit, (address(0), amt, note)))));
        if (ok) {
            require(wasNote && !w.isNote(note), "deposit with a note the owner did not register, or note not used up");
            ++poolDeposits;
            --notesLeft;
        }
    }

    function callWallet(bytes calldata data) external clock {
        _run(_one(W.Call(address(w), 0, data)));
    }

    struct Pending {
        uint256 value;
        uint256 validBefore;
        bytes32 nonce;
        bytes sig;
    }

    Pending[] internal pending;
    uint256 public paymentsSettled;
    uint256 internal agentKey = uint256(keccak256(abi.encodePacked("agent")));

    /// The agent registers a signed payment to the allowlisted owner: mostly valid until the latest deadline the wallet
    /// allows, sometimes for any validity up to 3 hours (refused past the deadline).
    function registerPayment(uint96 amt, uint32 ttl, bool any) external clock {
        amt = uint96(bound(amt, 25e6, 120e6));
        uint256 vb = block.timestamp + bound(ttl, 1, 3 hours);
        if (!any && vb > w.paymentDeadline(address(usd))) vb = w.paymentDeadline(address(usd));
        bytes32 nonce = keccak256(abi.encode(pending.length, block.timestamp));
        vm.prank(agent);
        try w.authorizePayment(address(usd), owner, amt, 0, vb, nonce) returns (bytes32 d) {
            (uint8 v, bytes32 r, bytes32 s_) = vm.sign(agentKey, d);
            pending.push(Pending(amt, vb, nonce, abi.encodePacked(r, s_, v)));
        } catch {}
    }

    /// Anyone settles a registered payment, whenever it likes (the clock moves with warp / warpEdge).
    function settlePayment(uint256 k) external clock {
        if (pending.length == 0) return;
        Pending memory p = pending[k % pending.length];
        uint256 u0 = usd.balanceOf(address(w));
        (bool ok,) = address(usd)
            .call(
                abi.encodeCall(
                    MockEip3009.transferWithAuthorization,
                    (address(w), owner, p.value, 0, p.validBefore, p.nonce, p.sig)
                )
            );
        uint256 uOut = u0 - usd.balanceOf(address(w));
        if (!ok) {
            require(uOut == 0, "failed settlement moved funds");
            return;
        }
        require(block.timestamp < p.validBefore && uOut == p.value, "settled out of terms");
        ++paymentsSettled;
        _recordUsd(uOut);
    }

    /// The agent proposes an over-cap send to the owner; the owner approves it (not charged, not in the history).
    function proposeAndApprove(uint96 amt) external clock {
        amt = uint96(bound(amt, 1, 5 ether));
        W.Call[] memory cs = _one(W.Call(owner, amt, ""));
        vm.prank(agent);
        bytes32 h = w.propose(cs, uint64(block.timestamp + 1 hours));
        vm.prank(owner);
        w.approveProposal(h, cs);
        ++approvedRuns;
    }

    function _run(W.Call[] memory cs) internal returns (bool ok) {
        uint256 e0 = address(w).balance;
        uint256 u0 = usd.balanceOf(address(w));
        vm.prank(agent);
        (ok,) = address(w).call(abi.encodeCall(W.execute, (cs)));
        uint256 eOut = e0 > address(w).balance ? e0 - address(w).balance : 0;
        uint256 uOut = u0 > usd.balanceOf(address(w)) ? u0 - usd.balanceOf(address(w)) : 0;
        if (!ok) {
            require(eOut == 0 && uOut == 0, "reverted batch moved funds");
            return false;
        }
        ++successes;
        if (eOut > 0) {
            ethT.push(block.timestamp);
            ethOut.push(eOut);
            if (eOut > maxEthOutInTx) maxEthOutInTx = eOut;
            uint256 s = _sumLastPeriod(ethT, ethOut);
            if (s > maxEthInPeriod) maxEthInPeriod = s;
        }
        _recordUsd(uOut);
    }

    function _recordUsd(uint256 uOut) internal {
        if (uOut > 0) {
            usdT.push(block.timestamp);
            usdOut.push(uOut);
            if (uOut > maxUsdOutInTx) maxUsdOutInTx = uOut;
            uint256 s = _sumLastPeriod(usdT, usdOut);
            if (s > maxUsdInPeriod) maxUsdInPeriod = s;
        }
    }

    /// Outflow in the closed interval [now - PERIOD, now]. Checked at every spend, this covers every interval of
    /// length PERIOD (the worst one ends at a spend).
    function _sumLastPeriod(uint256[] storage ts, uint256[] storage outs) internal view returns (uint256 s) {
        for (uint256 j = ts.length; j > 0; --j) {
            if (ts[j - 1] + PERIOD < block.timestamp) break;
            s += outs[j - 1];
        }
    }

    function _dep(address depositor, address recipient, address token, uint256 amt, bytes memory message)
        internal
        view
        returns (bytes memory)
    {
        bytes memory head = abi.encode(depositor, recipient, token, address(0xD0), amt, amt);
        bytes memory tail = abi.encode(
            uint256(4663),
            address(0),
            uint32(block.timestamp),
            uint32(block.timestamp + 1 hours),
            uint32(0),
            uint256(12 * 32)
        );
        return bytes.concat(
            bytes4(0x7b939232),
            head,
            tail,
            abi.encode(message.length),
            message,
            new bytes((32 - message.length % 32) % 32)
        );
    }

    function _q(address tIn, uint256 amt, address to) internal view returns (MQuote memory q) {
        q.user = address(w);
        q.tokenIn = tIn;
        q.tokenOut = address(omega);
        q.amountIn = amt;
        q.legs = new bytes[](0);
        q.minAmountOut = 1;
        q.recipient = to;
        q.deadline = uint64(block.timestamp + 600);
    }

    function _one(W.Call memory c) internal pure returns (W.Call[] memory cs) {
        cs = new W.Call[](1);
        cs[0] = c;
    }
}

contract OmegaAgentWalletV2Invariant is Test {
    W internal w;
    AgentV2Handler internal h;
    MockERC20 internal usd;
    MockSpokePool internal spoke;
    address internal owner = makeAddr("owner");
    address internal agent = makeAddr("agent");
    uint64 internal nonce0;

    function _c(uint8 kind, bool inTuple, uint8 arg, uint8 field) internal pure returns (W.Check memory) {
        return W.Check(kind, inTuple, arg, field);
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        usd = new MockEip3009("USD Coin", "2");
        MockERC20 omega = new MockERC20("Omega", "OMEGA", 18);
        MockSwapRouter router = new MockSwapRouter();
        MaliciousTargetV2 mal = new MaliciousTargetV2();
        spoke = new MockSpokePool();
        MockPrivacyPool pool = new MockPrivacyPool(address(0));
        OmegaAgentWalletFactoryV2 f = new OmegaAgentWalletFactoryV2();
        W.Policy memory p;
        p.agents = new W.AgentConfig[](1);
        p.agents[0] = W.AgentConfig(agent, uint64(block.timestamp + 3650 days));
        p.caps = new W.CapConfig[](2);
        p.caps[0] = W.CapConfig(address(0), 1 ether, 3 ether, 1 days);
        p.caps[1] = W.CapConfig(address(usd), 100e6, 250e6, 1 days);
        p.rules = new W.Rule[](4);
        p.rules[0].target = address(router);
        p.rules[0].selector = MockSwapRouter.swap.selector;
        p.rules[0].checks = new W.Check[](1);
        p.rules[0].checks[0] = _c(1, true, 0, 8);
        p.rules[1].target = address(mal);
        p.rules[1].selector = MaliciousTargetV2.poke.selector;
        p.rules[1].checks = new W.Check[](0);
        p.rules[2].target = address(spoke);
        p.rules[2].selector = 0x7b939232;
        p.rules[2].checks = new W.Check[](3);
        p.rules[2].checks[0] = _c(1, false, 0, 0);
        p.rules[2].checks[1] = _c(3, false, 1, 0);
        p.rules[2].checks[2] = _c(5, true, 11, 0);
        p.rules[3].target = address(pool);
        p.rules[3].selector = MockPrivacyPool.deposit.selector;
        p.rules[3].checks = new W.Check[](1);
        p.rules[3].checks[0] = _c(4, false, 2, 0);
        p.spenders = new address[](3);
        p.spenders[0] = address(router);
        p.spenders[1] = address(mal);
        p.spenders[2] = address(spoke);
        p.recipients = new address[](1);
        p.recipients[0] = owner;
        p.notes = new uint256[](20);
        for (uint256 i = 0; i < 20; ++i) p.notes[i] = i + 1;
        w = W(payable(f.createWallet(owner, 0, p)));
        mal.set(w, 5);
        vm.deal(address(w), 1_000 ether);
        usd.mint(address(w), 1_000_000e6);
        h = new AgentV2Handler(w, usd, router, mal, spoke, pool);
        h.setActors(omega, agent, owner, 20);
        bytes4[] memory sels = new bytes4[](13);
        sels[11] = AgentV2Handler.registerPayment.selector;
        sels[12] = AgentV2Handler.settlePayment.selector;
        sels[10] = AgentV2Handler.warpEdge.selector;
        sels[0] = AgentV2Handler.warp.selector;
        sels[1] = AgentV2Handler.swapEth.selector;
        sels[2] = AgentV2Handler.swapUsd.selector;
        sels[3] = AgentV2Handler.approveAndPull.selector;
        sels[4] = AgentV2Handler.sendEth.selector;
        sels[5] = AgentV2Handler.sendUsd.selector;
        sels[6] = AgentV2Handler.bridge.selector;
        sels[7] = AgentV2Handler.poolDeposit.selector;
        sels[8] = AgentV2Handler.callWallet.selector;
        sels[9] = AgentV2Handler.proposeAndApprove.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sels}));
        nonce0 = w.policyNonce();
        targetContract(address(h));
    }

    function invariant_rollingEthCapHolds() public view {
        assertLe(h.maxEthOutInTx(), 1 ether);
        assertLe(h.maxEthInPeriod(), 3 ether, "ETH outflow within one period above perPeriod");
    }

    function invariant_rollingUsdCapHolds() public view {
        assertLe(h.maxUsdOutInTx(), 100e6);
        assertLe(h.maxUsdInPeriod(), 250e6, "USD outflow within one period above perPeriod");
    }

    function invariant_policyUnchangedByAgent() public view {
        assertEq(w.policyNonce(), nonce0);
        assertEq(w.owner(), owner);
        (uint128 perTx, uint128 perPeriod, uint32 period) = w.cap(address(0));
        assertEq(perTx, 1 ether);
        assertEq(perPeriod, 3 ether);
        assertEq(period, 1 days);
        assertEq(w.rules().length, 4);
    }

    function invariant_noAllowanceLeft() public view {
        assertEq(usd.allowance(address(w), address(h.router())), 0);
        assertEq(usd.allowance(address(w), address(h.mal())), 0);
        assertEq(usd.allowance(address(w), address(spoke)), 0);
    }

    /// Bridge output only to an allowlisted recipient; refunds only to the wallet.
    function invariant_bridgeOnlyToRecipients() public view {
        if (spoke.deposits() == 0) return;
        assertEq(spoke.lastRecipient(), owner);
        assertEq(spoke.lastDepositor(), address(w));
    }

    /// Pool deposits only with the owner's notes, each once.
    function invariant_poolNotesOnlyOwners() public view {
        assertEq(h.poolDeposits() + h.notesLeft(), 20);
        uint256 left;
        for (uint256 i = 1; i <= 20; ++i) if (w.isNote(i)) ++left;
        assertEq(left, h.notesLeft());
    }

    function afterInvariant() public view {
        assertGt(h.successes(), 0);
        assertGt(h.maxEthOutInTx() + h.maxUsdOutInTx(), 0);
        assertGt(h.now_(), 1_800_000_000, "time moved");
    }

    function invariant_ownerCanAlwaysWithdraw() public {
        uint256 snap = vm.snapshotState();
        uint256 bal = address(w).balance;
        uint256 ub = usd.balanceOf(address(w));
        vm.startPrank(owner);
        w.withdraw(address(0), owner, bal);
        w.withdraw(address(usd), owner, ub);
        vm.stopPrank();
        assertEq(address(w).balance, 0);
        assertEq(usd.balanceOf(address(w)), 0);
        vm.revertToState(snap);
    }
}
