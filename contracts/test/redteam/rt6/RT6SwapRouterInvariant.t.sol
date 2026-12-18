// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {UniversalFixture} from "../../dex/UniversalFixture.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaUniversalSwapAdapter as U} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../../src/dex/OmegaSwapRouter.sol";
import {IV4PoolManagerSwap} from "../../../src/dex/interfaces/IUniversalVenues.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MaliciousSwapVenue} from "../../dex/mocks/UniversalMocks.sol";

/// @notice ETH recipient for `swapToEth` that misbehaves in its receive() in one selectable way.
contract RT6EthRecipient {
    enum Mode {
        Honest,
        ReenterSwap, // calls router.swap as q.user (no signature needed): must hit the reentrancy guard
        ReenterSwapToEth, // same through swapToEth
        CallUnlockCallback, // pretends to be the v4 callback: must be refused
        SendEthBack, // pushes the ETH back into the router: refused by receive()
        DonateWeth, // moves 1 wei of WETH into the router mid-swap: the clean-balance check must revert the swap
        ForwardEth, // forwards everything it got (smart-wallet style): delivered = 0
        InflateWithOwnWeth // unwraps its own WETH while being paid: the measured delta exceeds the payout
    }

    R public immutable router;
    MockERC20 public immutable weth;
    Mode public mode;
    bytes public reentryCall;
    bool public reentrySucceeded;
    address public constant FORWARD_TO = address(0xF0F0);

    constructor(R r, MockERC20 w) {
        router = r;
        weth = w;
    }

    function setMode(Mode m, bytes calldata call) external {
        mode = m;
        reentryCall = call;
    }

    function approveRouter(address token) external {
        MockERC20(token).approve(address(router), type(uint256).max);
    }

    receive() external payable {
        if (msg.sender != address(router)) return; // WETH.withdraw to self
        Mode m = mode;
        if (m == Mode.ReenterSwap || m == Mode.ReenterSwapToEth || m == Mode.CallUnlockCallback) {
            (bool ok,) = address(router).call(reentryCall);
            if (ok) reentrySucceeded = true;
        } else if (m == Mode.SendEthBack) {
            (bool ok,) = address(router).call{value: msg.value}("");
            if (ok) reentrySucceeded = true;
        } else if (m == Mode.DonateWeth) {
            weth.transfer(address(router), 1);
        } else if (m == Mode.ForwardEth) {
            payable(FORWARD_TO).transfer(msg.value);
        } else if (m == Mode.InflateWithOwnWeth) {
            (bool ok,) = address(weth).call(abi.encodeWithSignature("withdraw(uint256)", 1 ether));
            require(ok, "unwrap");
        }
    }
}

/// @notice Random actions against OmegaSwapRouter (SINK mode, real OmegaFeeSink + FeeCollector): every fee placement
///         and venue kind, a malicious extension venue in all its modes, fee-on-transfer output, fee-rate changes,
///         ETH payout to a hostile recipient, and relayed signed quotes with random tampering and replay.
contract RT6RouterHandler is Test {
    RT6SwapRouterInvariantTest internal t;
    R internal sr;
    OmegaFeeSink internal sink;

    mapping(address => uint256) public ghostFees;
    uint256 public okSwaps;
    uint256 public refused;
    uint256 public ethPayouts;
    // violations (all must stay false)
    bool public feeMismatch; // sink delta != event feeAmount, or fee != floor(base * bps / BPS) where checkable
    bool public tamperAccepted; // a relayed quote with a changed signed field executed
    bool public replayAccepted; // a used nonce executed again
    bool public reentryAccepted; // the hostile ETH recipient got a nested call through
    bool public belowMinOut; // recipient got less than minAmountOut on a successful swap

    bytes32 internal constant EXECUTED = keccak256(
        "UniversalSwapExecuted(bytes32,bytes32,address,address,address,uint256,address,uint256,uint256,address)"
    );

    constructor(RT6SwapRouterInvariantTest t_) {
        t = t_;
        sr = t_.srAddr();
        sink = t_.sinkAddr();
    }

    // ---------------------------------------------------------------- actions

    function swapInputFee(uint256 amt) external {
        amt = bound(amt, 1e9, 5e18);
        _do(t.qInputFee(amt), true, 0);
    }

    function swapOutputFeeV4(uint256 amt) external {
        amt = bound(amt, 1e12, 50_000e18);
        _do(t.qOutputFeeV4(amt), true, 2);
    }

    function swapMiddle(uint256 amt) external {
        amt = bound(amt, 1e15, 50_000e18);
        _do(t.qMiddle(amt), true, 1);
    }

    function swapV2TwoHop(uint256 amt) external {
        amt = bound(amt, 1e9, 1e18);
        _do(t.qV2(amt), true, 0);
    }

    function swapBadVenue(uint256 amt, uint8 mode) external {
        amt = bound(amt, 1e9, 1e18);
        t.setBadMode(mode % 7);
        _do(t.qBadVenue(amt), true, 0);
    }

    function swapFotOut(uint256 amt) external {
        amt = bound(amt, 1e12, 1e18);
        _do(t.qFot(amt), true, 0);
    }

    function changeFee(uint16 bps) external {
        t.setStdFee(uint16(bound(bps, 0, 100)));
    }

    /// swapToEth to the hostile recipient (q.user = trader).
    function swapToEthHostile(uint256 amt, uint8 mode) external {
        amt = bound(amt, 1e18, 20_000e18);
        RT6EthRecipient.Mode m = RT6EthRecipient.Mode(mode % 8);
        RT6EthRecipient rcp = t.recipient();
        bytes memory call;
        if (m == RT6EthRecipient.Mode.ReenterSwap) {
            call = abi.encodeCall(R.swap, (t.qRecipientOwn(), ""));
        } else if (m == RT6EthRecipient.Mode.ReenterSwapToEth) {
            call = abi.encodeCall(R.swapToEth, (t.qRecipientOwnToEth()));
        } else if (m == RT6EthRecipient.Mode.CallUnlockCallback) {
            call = abi.encodeCall(R.unlockCallback, (abi.encode(uint256(1), bytes(""))));
        }
        rcp.setMode(m, call);
        U.UniversalSwapQuote memory q = t.qToEth(amt, address(rcp));
        uint256 sinkBefore = MockERC20(q.feeToken).balanceOf(address(sink));
        uint256 e0 = address(rcp).balance;
        vm.recordLogs();
        vm.prank(q.user);
        try sr.swapToEth(q) returns (uint256 out, bytes32) {
            okSwaps++;
            ethPayouts++;
            if (rcp.reentrySucceeded()) reentryAccepted = true;
            (uint256 fee,) = _executed();
            if (MockERC20(q.feeToken).balanceOf(address(sink)) - sinkBefore != fee) feeMismatch = true;
            ghostFees[q.feeToken] += fee;
            // `out` is the recipient's measured ETH delta; for the honest mode it must equal the ETH actually paid.
            if (m == RT6EthRecipient.Mode.Honest && address(rcp).balance - e0 != out) feeMismatch = true;
            if (out < q.minAmountOut) belowMinOut = true;
        } catch {
            refused++;
        }
    }

    /// A relayer submits the trader's signed quote, tampering with one field (or none) first, then replays it.
    function relayed(uint256 amt, uint8 field) external {
        amt = bound(amt, 1e9, 1e18);
        U.UniversalSwapQuote memory q = t.qInputFee(amt);
        bytes memory sig = t.sign(q);
        uint8 f = field % 8;
        if (f == 1) q.recipient = address(0xBAD);
        else if (f == 2) q.minAmountOut = q.minAmountOut + 1;
        else if (f == 3) q.amountIn = q.amountIn + 1;
        else if (f == 4) q.deadline = q.deadline - 1;
        else if (f == 5) q.nonce = q.nonce + 1_000_000;
        else if (f == 6) q.legs[0].data = abi.encodePacked(address(t.w9Addr()), uint24(3000), address(t.memeAddr()), uint24(3000), address(t.meme2Addr()));
        else if (f == 7) q.feeBps = q.feeBps == 0 ? 1 : q.feeBps - 1;
        vm.prank(t.relayer());
        try sr.swap(q, sig) {
            if (f != 0) tamperAccepted = true;
            okSwaps++;
            ghostFees[q.feeToken] += q.amountIn * q.feeBps / 10_000;
            vm.prank(t.relayer());
            try sr.swap(q, sig) {
                replayAccepted = true;
            } catch {}
        } catch {
            refused++;
        }
    }

    // ---------------------------------------------------------------- internals

    /// @param side 0 input, 1 middle, 2 output.
    function _do(U.UniversalSwapQuote memory q, bool, uint8 side) internal {
        address ft = q.feeToken;
        uint256 before = MockERC20(ft).balanceOf(address(sink));
        uint256 r0 = MockERC20(q.tokenOut).balanceOf(q.recipient);
        vm.recordLogs();
        vm.prank(q.user);
        try sr.swap(q, "") {
            okSwaps++;
            uint256 got = MockERC20(ft).balanceOf(address(sink)) - before;
            (uint256 fee, uint256 amountOut) = _executed();
            if (got != fee) feeMismatch = true;
            if (side == 0 && fee != q.amountIn * q.feeBps / 10_000) feeMismatch = true;
            if (side == 2 && fee != (amountOut + fee) * q.feeBps / 10_000) feeMismatch = true;
            if (fee * 10_000 > (side == 0 ? q.amountIn : amountOut + fee) * 100 && side != 1) feeMismatch = true;
            if (MockERC20(q.tokenOut).balanceOf(q.recipient) - r0 < q.minAmountOut) belowMinOut = true;
            ghostFees[ft] += got;
            // replay by the user must fail
            vm.prank(q.user);
            try sr.swap(q, "") {
                replayAccepted = true;
            } catch {}
        } catch {
            refused++;
        }
    }

    function _executed() internal returns (uint256 fee, uint256 amountOut) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(sr) && logs[i].topics[0] == EXECUTED) {
                (,,,, fee, amountOut,) =
                    abi.decode(logs[i].data, (address, address, uint256, address, uint256, uint256, address));
            }
        }
    }
}

contract RT6SwapRouterInvariantTest is UniversalFixture {
    bytes32 internal constant SINK_PID = keccak256("omega.product.payments.fees.rt6");

    R internal sr;
    OmegaFeeSink internal sink;
    RT6RouterHandler internal h;
    RT6EthRecipient public recipient;
    address public relayer = makeAddr("rt6-relayer");
    uint256 internal rnonce = 1 << 128;

    function setUp() public override {
        super.setUp();
        sink = new OmegaFeeSink(collector, SINK_PID);
        vm.prank(admin);
        collector.registerProduct(SINK_PID, address(sink), keccak256("rt6 sink"));
        address[] memory stables = new address[](2);
        stables[0] = address(usdc);
        stables[1] = address(usdg);
        address[] memory v = new address[](6);
        uint8[] memory k = new uint8[](6);
        (v[0], k[0]) = (address(v3), 0);
        (v[1], k[1]) = (address(pm), 1);
        (v[2], k[2]) = (address(venue), 2);
        (v[3], k[3]) = (address(badVenue), 2);
        (v[4], k[4]) = (hookOk, 3);
        (v[5], k[5]) = (address(v2), 4);
        sr = new R(admin, collector, IOmegaFeeConfig(address(feeCfg)), bytes32(0), address(sink), address(w9), stables, 2 days, v, k, address(0));

        w9.mint(trader, 1_000_000e18);
        meme.mint(trader, 100_000_000e18);
        fot.mint(trader, 100_000_000e18);
        vm.startPrank(trader);
        w9.approve(address(sr), type(uint256).max);
        meme.approve(address(sr), type(uint256).max);
        meme2.approve(address(sr), type(uint256).max);
        fot.approve(address(sr), type(uint256).max);
        vm.stopPrank();

        recipient = new RT6EthRecipient(sr, MockERC20(address(w9)));
        w9.mint(address(recipient), 1_000e18);
        meme.mint(address(recipient), 1_000_000e18);
        vm.deal(address(w9), address(w9).balance + 1_000e18); // back the minted WETH for withdraw()
        recipient.approveRouter(address(w9));
        recipient.approveRouter(address(meme));

        h = new RT6RouterHandler(this);
        targetContract(address(h));
    }

    // ---------------------------------------------------------------- accessors for the handler

    function srAddr() external view returns (R) {
        return sr;
    }

    function sinkAddr() external view returns (OmegaFeeSink) {
        return sink;
    }

    function w9Addr() external view returns (address) {
        return address(w9);
    }

    function memeAddr() external view returns (address) {
        return address(meme);
    }

    function meme2Addr() external view returns (address) {
        return address(meme2);
    }

    function setBadMode(uint8 m) external {
        badVenue.setMode(MaliciousSwapVenue.Mode(m));
    }

    function setStdFee(uint16 bps) external {
        feeCfg.set(keccak256("SWAP_STANDARD"), bps);
    }

    function sign(U.UniversalSwapQuote memory q) external view returns (bytes memory) {
        (uint8 v, bytes32 r_, bytes32 s) = vm.sign(traderPk, sr.quoteHash(q));
        return abi.encodePacked(r_, s, v);
    }

    // ---------------------------------------------------------------- quote factories

    function _rq(address tokenIn, address tokenOut, uint256 amountIn, U.Leg[] memory legs)
        internal
        returns (U.UniversalSwapQuote memory q)
    {
        q.user = trader;
        q.tokenIn = tokenIn;
        q.tokenOut = tokenOut;
        q.amountIn = amountIn;
        q.legs = legs;
        address mid = legs.length == 2 ? legs[0].tokenOut : address(0);
        (, q.feeToken) = sr.feeSideFor(tokenIn, mid, tokenOut);
        q.feeBps = sr.currentFeeBps(tokenIn, tokenOut);
        q.minAmountOut = 1;
        q.recipient = trader;
        q.nonce = ++nonceCounter;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function qInputFee(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _rq(address(w9), address(meme), amt, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
    }

    function qOutputFeeV4(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        return _rq(address(meme), address(w9), amt, _one(_v4Leg(_hop(k, false), address(meme), address(w9))));
    }

    function qMiddle(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        return _rq(
            address(meme),
            address(meme2),
            amt,
            _two(_v4Leg(_hop(k, false), address(meme), address(w9)), _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2)))
        );
    }

    function qV2(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _rq(address(w9), address(meme2), amt, _one(_v2Leg(_p3(address(w9), address(meme), address(meme2)))));
    }

    function qBadVenue(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _rq(address(w9), address(meme), amt, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
    }

    function qFot(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _rq(address(w9), address(fot), amt, _one(_v3Leg(_path2(address(w9), address(fot)), address(w9), address(fot))));
    }

    function qToEth(uint256 amt, address to) external returns (U.UniversalSwapQuote memory q) {
        q = _rq(address(meme), address(w9), amt, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        q.recipient = to;
    }

    /// A quote whose user is the hostile recipient itself (so a nested call would need no signature).
    function qRecipientOwn() external returns (U.UniversalSwapQuote memory q) {
        q = _rq(address(w9), address(meme), 1e15, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
        q.user = address(recipient);
        q.recipient = address(0xCAFE);
        q.nonce = ++rnonce;
    }

    function qRecipientOwnToEth() external returns (U.UniversalSwapQuote memory q) {
        q = _rq(address(meme), address(w9), 1e18, _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9))));
        q.user = address(recipient);
        q.recipient = address(0xCAFE);
        q.nonce = ++rnonce;
    }

    // ---------------------------------------------------------------- invariants

    function invariant_routerHoldsNothing() public view {
        address[8] memory tk =
            [address(w9), address(usdc), address(usdg), address(meme), address(meme2), address(fot), address(honey), address(weth)];
        for (uint256 i = 0; i < tk.length; ++i) {
            assertEq(MockERC20(tk[i]).balanceOf(address(sr)), 0, "router holds a token");
            assertEq(MockERC20(tk[i]).allowance(address(sr), address(v3)), 0, "allowance v3");
            assertEq(MockERC20(tk[i]).allowance(address(sr), address(venue)), 0, "allowance venue");
            assertEq(MockERC20(tk[i]).allowance(address(sr), address(badVenue)), 0, "allowance badVenue");
            assertEq(MockERC20(tk[i]).allowance(address(sr), address(v2)), 0, "allowance v2");
            assertEq(MockERC20(tk[i]).allowance(address(sr), address(pm)), 0, "allowance pm");
            assertEq(MockERC20(tk[i]).allowance(address(sr), address(collector)), 0, "allowance collector");
        }
        assertEq(address(sr).balance, 0, "router holds ETH");
    }

    function invariant_sinkHoldsExactlyTheFees() public view {
        assertEq(w9.balanceOf(address(sink)), h.ghostFees(address(w9)), "WETH fees");
        assertEq(meme.balanceOf(address(sink)), 0, "a non-fee token reached the sink");
        assertEq(fot.balanceOf(address(sink)), 0, "a non-fee token reached the sink");
    }

    function invariant_noViolation() public view {
        assertFalse(h.feeMismatch(), "fee mismatch");
        assertFalse(h.tamperAccepted(), "tampered relayed quote executed");
        assertFalse(h.replayAccepted(), "nonce replay executed");
        assertFalse(h.reentryAccepted(), "nested call from the ETH recipient got through");
        assertFalse(h.belowMinOut(), "recipient got less than minAmountOut");
    }

    function afterInvariant() public view {
        assertGt(h.okSwaps(), 0, "no swap succeeded in this run");
    }
}
