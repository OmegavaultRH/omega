// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {XChainFixture, MockInboxMessenger, MockArbSysMessenger} from "./XChainFixture.sol";
import {OmegaXChainEndpoint} from "../../src/xchain/OmegaXChainEndpoint.sol";
import {XChain} from "../../src/xchain/XChain.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// Random sequences on two simulated chains, both directions: opens, fills, cancels, out-of-order and DUPLICATE message
/// deliveries, proof-free refunds, time jumps and fee flushes. ADR-004 §9 accounting must hold after every step.
contract XChainHandler is XChainFixture {
    struct Tracked {
        bytes32 id;
        XChain.Intent it;
        OmegaXChainEndpoint src;
        OmegaXChainEndpoint.EscrowStatus last;
    }

    Tracked[] internal ts;
    // ghost[endpoint][asset]
    mapping(address => mapping(address => uint256)) public gIn;
    mapping(address => mapping(address => uint256)) public gReleased;
    mapping(address => mapping(address => uint256)) public gFees;
    mapping(address => mapping(address => uint256)) public gRefunded;
    mapping(address => mapping(address => uint256)) public gFlushed;
    uint256 public duplicates;
    uint256 public releasedWithoutFill; // must stay 0

    constructor() {
        setUp();
        vm.deal(user, 1e30);
        vm.deal(relayer, 1e30);
        vm.deal(address(this), 1e30); // pays the retryable of a permissionless cancel on Ethereum
        tokL1.mint(user, 1e30);
        tokL2.mint(user, 1e30);
        tokL1.mint(relayer, 1e30);
        tokL2.mint(relayer, 1e30);
    }

    function count() external view returns (uint256) {
        return ts.length;
    }

    function tracked(uint256 i) external view returns (bytes32, OmegaXChainEndpoint, XChain.Intent memory) {
        return (ts[i].id, ts[i].src, ts[i].it);
    }

    // ------------------------------------------------------------------ actions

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
        OmegaXChainEndpoint dst = OmegaXChainEndpoint(t.it.dstEndpoint);
        if (_fillStatus(dst, t.id) != OmegaXChainEndpoint.FillStatus.None || block.timestamp > t.it.fillDeadline) return;
        _fill(t.it);
    }

    function cancel(uint256 seed) external {
        if (ts.length == 0) return;
        Tracked storage t = ts[seed % ts.length];
        OmegaXChainEndpoint dst = OmegaXChainEndpoint(t.it.dstEndpoint);
        if (_fillStatus(dst, t.id) != OmegaXChainEndpoint.FillStatus.None || block.timestamp <= t.it.fillDeadline) return;
        _cancel(t.it);
    }

    /// Deliver any queued L1→L2 retryable, in any order, possibly again (a duplicate must be a no-op).
    function deliverToL2(uint256 seed) external {
        uint256 n = inbox.count();
        if (n == 0) return;
        uint256 i = seed % n;
        MockInboxMessenger.Ticket memory tk = inbox.get(i);
        _onL2();
        vm.prank(address(uint160(tk.from) + ALIAS));
        (bool ok,) = tk.to.call(tk.data);
        require(ok, "delivery must never revert");
        _sync();
    }

    function deliverToL1(uint256 seed) external {
        uint256 n = arbsys.count();
        if (n == 0) return;
        MockArbSysMessenger.Msg memory m = arbsys.get(seed % n);
        _onL1();
        (bool ok,) = bridge.executeCall(m.from, m.to, m.data);
        require(ok, "delivery must never revert");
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

    /// Record every escrow status transition since the last step.
    function _sync() internal {
        for (uint256 i = 0; i < ts.length; ++i) {
            Tracked storage t = ts[i];
            (OmegaXChainEndpoint.EscrowStatus s,,,,,) = t.src.escrows(t.id);
            if (s == t.last) continue;
            require(t.last == OmegaXChainEndpoint.EscrowStatus.Open, "a settled escrow changed again");
            address a = t.it.inputAsset;
            if (s == OmegaXChainEndpoint.EscrowStatus.Released) {
                gReleased[address(t.src)][a] += t.it.inputAmount;
                gFees[address(t.src)][a] += t.it.feeAmount;
                if (_fillStatus(OmegaXChainEndpoint(t.it.dstEndpoint), t.id) != OmegaXChainEndpoint.FillStatus.Filled) {
                    ++releasedWithoutFill;
                }
            } else if (s == OmegaXChainEndpoint.EscrowStatus.Refunded) {
                gRefunded[address(t.src)][a] += t.it.inputAmount + t.it.feeAmount;
            }
            t.last = s;
        }
    }

    // ------------------------------------------------------------------ views for the invariants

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

contract OmegaXChainInvariantTest is Test {
    XChainHandler internal h;

    function setUp() public {
        h = new XChainHandler();
        targetContract(address(h));
        bytes4[] memory s = new bytes4[](8);
        s[0] = XChainHandler.open.selector;
        s[1] = XChainHandler.fill.selector;
        s[2] = XChainHandler.cancel.selector;
        s[3] = XChainHandler.deliverToL2.selector;
        s[4] = XChainHandler.deliverToL1.selector;
        s[5] = XChainHandler.refund.selector;
        s[6] = XChainHandler.warp.selector;
        s[7] = XChainHandler.flush.selector;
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

    /// ADR-004 §9: escrowed_in = released + fees + refunded + in_flight, per endpoint and asset.
    function invariant_accounting() public view {
        _each(_accounting);
    }

    function _accounting(OmegaXChainEndpoint e, address a) internal view {
        assertEq(
            h.gIn(address(e), a),
            h.gReleased(address(e), a) + h.gFees(address(e), a) + h.gRefunded(address(e), a) + e.totalEscrowed(a),
            "in == released + fees + refunded + in flight"
        );
        assertEq(h.gFees(address(e), a), e.feesAccrued(a) + h.gFlushed(address(e), a), "fees accrued or flushed");
    }

    /// The endpoint holds exactly what it owes: open escrows + unflushed fees + credits. No reserve, nothing extra.
    function invariant_solvent_exact() public view {
        _each(_solvent);
    }

    function _solvent(OmegaXChainEndpoint e, address a) internal view {
        uint256 bal = a == address(0) ? address(e).balance : MockERC20(a).balanceOf(address(e));
        assertEq(bal, e.totalEscrowed(a) + e.feesAccrued(a) + e.totalOwed(a), "balance == obligations");
    }

    /// Open escrows sum to totalEscrowed; every release had a fill on the destination; fills and cancels exclusive.
    function invariant_escrowsMatchAndReleaseNeedsFill() public view {
        assertEq(h.releasedWithoutFill(), 0, "release without a destination fill");
        (OmegaXChainEndpoint a, OmegaXChainEndpoint b) = h.endpoints();
        (address t2, address t1) = h.tokens();
        uint256[4] memory open;
        uint256 n = h.count();
        for (uint256 i = 0; i < n; ++i) {
            (bytes32 id, OmegaXChainEndpoint src,) = h.tracked(i);
            (OmegaXChainEndpoint.EscrowStatus s,, address asset,, uint128 amt, uint128 fee) = src.escrows(id);
            if (s != OmegaXChainEndpoint.EscrowStatus.Open) continue;
            uint256 k = (src == a ? 0 : 2) + (asset == address(0) ? 0 : 1);
            open[k] += uint256(amt) + fee;
        }
        assertEq(open[0], a.totalEscrowed(address(0)));
        assertEq(open[1], a.totalEscrowed(t2));
        assertEq(open[2], b.totalEscrowed(address(0)));
        assertEq(open[3], b.totalEscrowed(t1));
    }

    /// Relayers are repaid exactly the released (net) escrow, never more.
    function invariant_relayerPaidExactlyReleased() public view {
        (OmegaXChainEndpoint a, OmegaXChainEndpoint b) = h.endpoints();
        (address t2, address t1) = h.tokens();
        address r = h.repayAddr();
        assertEq(r.balance, h.gReleased(address(a), address(0)) + h.gReleased(address(b), address(0)));
        assertEq(MockERC20(t2).balanceOf(r), h.gReleased(address(a), t2));
        assertEq(MockERC20(t1).balanceOf(r), h.gReleased(address(b), t1));
    }
}
