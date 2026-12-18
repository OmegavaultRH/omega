// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {XChainFixture, MockInboxMessenger, MockArbSysMessenger} from "../../xchain/XChainFixture.sol";
import {OmegaXChainEndpoint} from "../../../src/xchain/OmegaXChainEndpoint.sol";
import {XChain} from "../../../src/xchain/XChain.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// Round 3 (track A) invariant campaign: the round-1 action set (test/xchain/OmegaXChainInvariant.t.sol) plus
/// resendMessage (RT3-X-01) by anyone, griefing cancels with the cheapest retryable, and LOST messages (a ticket that
/// is never delivered). Differences from the round-1 handler (RT3-X-04): violations are COUNTED, never `require`d.
/// With fail_on_revert = false (foundry.toml) a handler `require` that fails only reverts that one call, which also
/// rolls back the very state change that broke the rule, so the campaign could never report it.
contract RT3XChainHandler is XChainFixture {
    struct Tracked {
        bytes32 id;
        XChain.Intent it;
        OmegaXChainEndpoint src;
        OmegaXChainEndpoint.EscrowStatus last;
    }

    Tracked[] internal ts;
    mapping(address => mapping(address => uint256)) public gIn;
    mapping(address => mapping(address => uint256)) public gReleased;
    mapping(address => mapping(address => uint256)) public gFees;
    mapping(address => mapping(address => uint256)) public gRefunded;
    mapping(address => mapping(address => uint256)) public gFlushed;
    uint256 public settledTwice; // must stay 0
    uint256 public releasedWithoutFill; // must stay 0
    uint256 public refundedAfterFill; // must stay 0 unless via the proof-free refund (counted separately)
    uint256 public deliveryReverted; // must stay 0
    uint256 public resends;
    address internal griefer = makeAddr("rt3-griefer");

    constructor() {
        setUp();
        vm.deal(user, 1e30);
        vm.deal(relayer, 1e30);
        vm.deal(griefer, 1e30);
        vm.deal(address(this), 1e30);
        tokL1.mint(user, 1e30);
        tokL2.mint(user, 1e30);
        tokL1.mint(relayer, 1e30);
        tokL2.mint(relayer, 1e30);
    }

    function count() external view returns (uint256) {
        return ts.length;
    }

    function tracked(uint256 i) external view returns (bytes32, OmegaXChainEndpoint) {
        return (ts[i].id, ts[i].src);
    }

    function open(bool fromL2, bool token, uint256 amount, uint256 out) external {
        OmegaXChainEndpoint src = fromL2 ? OmegaXChainEndpoint(address(l2)) : OmegaXChainEndpoint(address(l1));
        address inAsset = token ? (fromL2 ? address(tokL2) : address(tokL1)) : address(0);
        address outAsset = token ? (fromL2 ? address(tokL1) : address(tokL2)) : address(0);
        amount = bound(amount, 1, token ? 1e12 : 100 ether);
        out = bound(out, 1, amount);
        (, uint256 avail) = src.availableIntake(inAsset);
        if (amount > avail) return;
        (bytes32 id, XChain.Intent memory it) = _open(src, user, _params(inAsset, amount, outAsset, out));
        ts.push(Tracked(id, it, src, OmegaXChainEndpoint.EscrowStatus.Open));
        gIn[address(src)][inAsset] += amount;
    }

    function fill(uint256 seed) external {
        if (ts.length == 0) return;
        Tracked storage t = ts[seed % ts.length];
        if (_fillStatus(OmegaXChainEndpoint(t.it.dstEndpoint), t.id) != OmegaXChainEndpoint.FillStatus.None || block.timestamp > t.it.fillDeadline) return;
        _fill(t.it);
    }

    /// A griefer cancels with the cheapest legal retryable (its ticket may then be "lost": never delivered).
    function griefCancel(uint256 seed) external {
        if (ts.length == 0) return;
        Tracked storage t = ts[seed % ts.length];
        OmegaXChainEndpoint dst = OmegaXChainEndpoint(t.it.dstEndpoint);
        if (_fillStatus(dst, t.id) != OmegaXChainEndpoint.FillStatus.None || block.timestamp <= t.it.fillDeadline) return;
        if (address(dst) == address(l1)) {
            _onL1();
            vm.prank(griefer);
            l1.cancelExpired{value: 1 + 100_000 * 2}(t.it, abi.encode(uint256(1), uint256(100_000), uint256(2)));
        } else {
            _onL2();
            vm.prank(griefer);
            l2.cancelExpired(t.it, "");
        }
    }

    /// Anyone re-sends the destination's recorded outcome.
    function resend(uint256 seed, bool asGriefer) external {
        if (ts.length == 0) return;
        Tracked storage t = ts[seed % ts.length];
        OmegaXChainEndpoint dst = OmegaXChainEndpoint(t.it.dstEndpoint);
        if (_fillStatus(dst, t.id) == OmegaXChainEndpoint.FillStatus.None) return;
        address who = asGriefer ? griefer : user;
        if (address(dst) == address(l1)) {
            _onL1();
            vm.prank(who);
            l1.resendMessage{value: _valueL1()}(t.id, _gasL1());
        } else {
            _onL2();
            vm.prank(who);
            l2.resendMessage(t.id, "");
        }
        ++resends;
    }

    /// Deliver any queued message, in any order, any number of times; never-picked ones are the "lost" tickets.
    function deliverToL2(uint256 seed) external {
        uint256 n = inbox.count();
        if (n == 0) return;
        MockInboxMessenger.Ticket memory tk = inbox.get(seed % n);
        _onL2();
        vm.prank(address(uint160(tk.from) + ALIAS));
        (bool ok,) = tk.to.call(tk.data);
        if (!ok) ++deliveryReverted;
        _sync();
    }

    function deliverToL1(uint256 seed) external {
        uint256 n = arbsys.count();
        if (n == 0) return;
        MockArbSysMessenger.Msg memory m = arbsys.get(seed % n);
        _onL1();
        (bool ok,) = bridge.executeCall(m.from, m.to, m.data);
        if (!ok) ++deliveryReverted;
        _sync();
    }

    function refund(uint256 seed) external {
        if (ts.length == 0) return;
        Tracked storage t = ts[seed % ts.length];
        (OmegaXChainEndpoint.EscrowStatus s,,, uint64 at,,) = t.src.escrows(t.id);
        if (s != OmegaXChainEndpoint.EscrowStatus.Open || block.timestamp < at) return;
        t.src.refund(t.id);
        _sync();
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 4 days));
    }

    function flush(bool onL2, bool token) external {
        OmegaXChainEndpoint e = onL2 ? OmegaXChainEndpoint(address(l2)) : OmegaXChainEndpoint(address(l1));
        address a = token ? (onL2 ? address(tokL2) : address(tokL1)) : address(0);
        uint256 f = e.feesAccrued(a);
        if (f == 0) return;
        e.flushFees(a);
        gFlushed[address(e)][a] += f;
    }

    function _sync() internal {
        for (uint256 i = 0; i < ts.length; ++i) {
            Tracked storage t = ts[i];
            (OmegaXChainEndpoint.EscrowStatus s,,,,,) = t.src.escrows(t.id);
            if (s == t.last) continue;
            if (t.last != OmegaXChainEndpoint.EscrowStatus.Open) ++settledTwice;
            address a = t.it.inputAsset;
            OmegaXChainEndpoint.FillStatus fs = _fillStatus(OmegaXChainEndpoint(t.it.dstEndpoint), t.id);
            if (s == OmegaXChainEndpoint.EscrowStatus.Released) {
                gReleased[address(t.src)][a] += t.it.inputAmount;
                gFees[address(t.src)][a] += t.it.feeAmount;
                if (fs != OmegaXChainEndpoint.FillStatus.Filled) ++releasedWithoutFill;
            } else if (s == OmegaXChainEndpoint.EscrowStatus.Refunded) {
                gRefunded[address(t.src)][a] += t.it.inputAmount + t.it.feeAmount;
                // A refund via message needs a destination cancel; the proof-free refund may follow an undelivered fill.
                (,,, uint64 at,,) = t.src.escrows(t.id);
                if (fs == OmegaXChainEndpoint.FillStatus.Filled && block.timestamp < at) ++refundedAfterFill;
            }
            t.last = s;
        }
    }

    function endpoints() external view returns (OmegaXChainEndpoint, OmegaXChainEndpoint) {
        return (OmegaXChainEndpoint(address(l2)), OmegaXChainEndpoint(address(l1)));
    }

    function tokens() external view returns (address, address) {
        return (address(tokL2), address(tokL1));
    }

    function repayAddr() external view returns (address) {
        return repay;
    }
}

contract RT3XChainInvariantTest is Test {
    RT3XChainHandler internal h;

    function setUp() public {
        h = new RT3XChainHandler();
        targetContract(address(h));
        bytes4[] memory s = new bytes4[](10);
        s[0] = RT3XChainHandler.open.selector;
        s[1] = RT3XChainHandler.fill.selector;
        s[2] = RT3XChainHandler.griefCancel.selector;
        s[3] = RT3XChainHandler.resend.selector;
        s[4] = RT3XChainHandler.deliverToL2.selector;
        s[5] = RT3XChainHandler.deliverToL1.selector;
        s[6] = RT3XChainHandler.refund.selector;
        s[7] = RT3XChainHandler.warp.selector;
        s[8] = RT3XChainHandler.flush.selector;
        s[9] = RT3XChainHandler.resend.selector; // weight resends twice
        targetSelector(FuzzSelector({addr: address(h), selectors: s}));
    }

    function _each(function(OmegaXChainEndpoint, address) internal view check) internal view {
        (OmegaXChainEndpoint a, OmegaXChainEndpoint b) = h.endpoints();
        (address t2, address t1) = h.tokens();
        check(a, address(0));
        check(a, t2);
        check(b, address(0));
        check(b, t1);
    }

    function invariant_RT3_neverSettledTwice_neverReleasedWithoutFill() public view {
        assertEq(h.settledTwice(), 0, "an escrow was paid out twice");
        assertEq(h.releasedWithoutFill(), 0, "release without a destination fill");
        assertEq(h.refundedAfterFill(), 0, "refund by message although the destination recorded a fill");
        assertEq(h.deliveryReverted(), 0, "a delivery reverted");
    }

    function invariant_RT3_accountingAndExactSolvency() public view {
        _each(_check);
    }

    function _check(OmegaXChainEndpoint e, address a) internal view {
        assertEq(
            h.gIn(address(e), a),
            h.gReleased(address(e), a) + h.gFees(address(e), a) + h.gRefunded(address(e), a) + e.totalEscrowed(a),
            "in == released + fees + refunded + in flight"
        );
        uint256 bal = a == address(0) ? address(e).balance : MockERC20(a).balanceOf(address(e));
        assertEq(bal, e.totalEscrowed(a) + e.feesAccrued(a) + e.totalOwed(a), "balance == obligations");
    }

    function invariant_RT3_relayerPaidExactlyReleased() public view {
        (OmegaXChainEndpoint a, OmegaXChainEndpoint b) = h.endpoints();
        (address t2, address t1) = h.tokens();
        address r = h.repayAddr();
        assertEq(r.balance, h.gReleased(address(a), address(0)) + h.gReleased(address(b), address(0)));
        assertEq(MockERC20(t2).balanceOf(r), h.gReleased(address(a), t2));
        assertEq(MockERC20(t1).balanceOf(r), h.gReleased(address(b), t1));
    }
}
