// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {UniversalFixture} from "../../dex/UniversalFixture.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaUniversalSwapAdapter as U} from "../../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../../src/dex/OmegaSwapRouter.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {RT6EthRecipient} from "./RT6SwapRouterInvariant.t.sol";

/// RT6 — `swapToEth` payout (the router's only call to a user-chosen address with value) against a hostile recipient.
/// Same code as the live router 0x87fA…058b; local mocks (UniversalFixture), SINK mode into a real OmegaFeeSink.
contract RT6SwapRouterEthPayoutTest is UniversalFixture {
    R internal sr;
    OmegaFeeSink internal sink;
    RT6EthRecipient internal rcp;

    function setUp() public override {
        super.setUp();
        sink = new OmegaFeeSink(collector, keccak256("rt6.sink"));
        vm.prank(admin);
        collector.registerProduct(keccak256("rt6.sink"), address(sink), bytes32(0));
        address[] memory stables = new address[](0);
        address[] memory v = new address[](1);
        uint8[] memory k = new uint8[](1);
        (v[0], k[0]) = (address(v3), 0);
        sr = new R(admin, collector, IOmegaFeeConfig(address(feeCfg)), bytes32(0), address(sink), address(w9), stables, 2 days, v, k, address(0));
        vm.startPrank(trader);
        meme.approve(address(sr), type(uint256).max);
        w9.approve(address(sr), type(uint256).max);
        vm.stopPrank();
        rcp = new RT6EthRecipient(sr, MockERC20(address(w9)));
        vm.deal(address(this), 100e18);
        w9.deposit{value: 100e18}();
        w9.transfer(address(rcp), 100e18);
        meme.mint(address(rcp), 1_000_000e18);
        rcp.approveRouter(address(w9));
        rcp.approveRouter(address(meme));
    }

    function _q(uint256 amt, address to) internal returns (U.UniversalSwapQuote memory q) {
        U.Leg[] memory legs = _one(_v3Leg(_path2(address(meme), address(w9)), address(meme), address(w9)));
        q.user = trader;
        q.tokenIn = address(meme);
        q.tokenOut = address(w9);
        q.amountIn = amt;
        q.legs = legs;
        q.feeToken = address(w9);
        q.feeBps = STD_BPS;
        q.minAmountOut = 1;
        q.recipient = to;
        q.nonce = ++nonceCounter;
        q.deadline = uint64(block.timestamp + 10 minutes);
    }

    function _net(uint256 amt) internal view returns (uint256) {
        uint256 gross = v3.quotePath(_path2(address(meme), address(w9)), amt);
        return gross - gross * STD_BPS / 10_000;
    }

    /// INFO RT6-R-01: `_deliverEth` reports (and checks minAmountOut against) the recipient's ETH balance delta. A
    /// recipient that obtains ETH from elsewhere inside its receive() (here: unwrapping its own WETH) inflates the
    /// returned amount and the DeliveredAsEth / UniversalSwapExecuted `amountOut`, and can make a swap pass a
    /// minAmountOut that the swap itself did not reach. Only q.user can call swapToEth and q.user picks the
    /// recipient, so only the user's own slippage guard is affected; indexers must not treat the event amount as
    /// the swap output (use WETH Withdrawal / quote math instead).
    function test_RT6R01_recipientInflatesMeasuredEthDelivery() public {
        uint256 amt = 10_000e18;
        uint256 net = _net(amt);
        rcp.setMode(RT6EthRecipient.Mode.InflateWithOwnWeth, "");
        U.UniversalSwapQuote memory q = _q(amt, address(rcp));
        q.minAmountOut = net + 0.5 ether; // the swap cannot reach this
        uint256 e0 = address(rcp).balance;
        vm.recordLogs();
        vm.prank(trader);
        (uint256 out,) = sr.swapToEth(q);
        assertEq(out, net + 1 ether, "reported = real output + 1 ETH the recipient unwrapped itself");
        assertEq(address(rcp).balance - e0, net + 1 ether);
        assertGt(out, q.minAmountOut, "minAmountOut 'met' although the swap delivered only net");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(sr) && logs[i].topics[0] == R.DeliveredAsEth.selector) {
                assertEq(abi.decode(logs[i].data, (uint256)), net + 1 ether, "event amount inflated");
                seen = true;
            }
        }
        assertTrue(seen);
        assertEq(address(sr).balance, 0);
        assertEq(w9.balanceOf(address(sr)), 0);
    }

    /// INFO RT6-R-01 (other direction): a recipient that forwards ETH on receipt (splitter / some smart wallets)
    /// shows a zero delta, so swapToEth to it reverts InsufficientOutput. Fail-closed; the user can take WETH.
    function test_RT6R01_forwardingRecipientCannotReceiveEth() public {
        rcp.setMode(RT6EthRecipient.Mode.ForwardEth, "");
        U.UniversalSwapQuote memory q = _q(10_000e18, address(rcp));
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(R.InsufficientOutput.selector, 0, 1));
        sr.swapToEth(q);
    }

    /// A nested swap by the recipient (as its own q.user, no signature needed) hits the guard; the outer swap pays.
    function test_RT6_reenterSwapFromPayout_blocked() public {
        U.UniversalSwapQuote memory inner = _q(1e18, address(0xCAFE));
        inner.user = address(rcp);
        rcp.setMode(RT6EthRecipient.Mode.ReenterSwap, abi.encodeCall(R.swap, (inner, "")));
        U.UniversalSwapQuote memory q = _q(10_000e18, address(rcp));
        uint256 e0 = address(rcp).balance;
        uint256 expected = _net(10_000e18);
        vm.prank(trader);
        sr.swapToEth(q);
        assertFalse(rcp.reentrySucceeded());
        assertEq(address(rcp).balance - e0, expected);
        assertFalse(sr.nonceUsed(address(rcp), inner.nonce), "inner nonce untouched");
    }

    function test_RT6_unlockCallbackFromPayout_refused() public {
        rcp.setMode(RT6EthRecipient.Mode.CallUnlockCallback, abi.encodeCall(R.unlockCallback, (abi.encode(uint256(1), bytes("")))));
        U.UniversalSwapQuote memory q = _q(10_000e18, address(rcp));
        vm.prank(trader);
        sr.swapToEth(q);
        assertFalse(rcp.reentrySucceeded());
    }

    function test_RT6_ethSentBackDuringPayout_refused() public {
        rcp.setMode(RT6EthRecipient.Mode.SendEthBack, "");
        U.UniversalSwapQuote memory q = _q(10_000e18, address(rcp));
        vm.prank(trader);
        sr.swapToEth(q); // nested send refused by receive(); recipient keeps the ETH
        assertFalse(rcp.reentrySucceeded());
        assertEq(address(sr).balance, 0);
    }

    function test_RT6_tokenDonatedDuringPayout_revertsWholeSwap() public {
        rcp.setMode(RT6EthRecipient.Mode.DonateWeth, "");
        U.UniversalSwapQuote memory q = _q(10_000e18, address(rcp));
        uint256 m0 = meme.balanceOf(trader);
        vm.prank(trader);
        vm.expectRevert(); // AdapterBalanceChanged(w9, 0, 1)
        sr.swapToEth(q);
        assertEq(meme.balanceOf(trader), m0, "nothing taken");
        assertFalse(sr.nonceUsed(trader, q.nonce), "nonce still free");
    }
}
