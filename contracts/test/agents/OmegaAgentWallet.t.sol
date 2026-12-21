// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {OmegaAgentWallet as W} from "../../src/agents/OmegaAgentWallet.sol";
import {OmegaAgentWalletFactory} from "../../src/agents/OmegaAgentWalletFactory.sol";
import {MQuote, MockSwapRouter, MockBridge, MaliciousTarget} from "./AgentWalletMocks.sol";

contract AgentWalletBase is Test {
    address internal owner = makeAddr("owner");
    address internal agent = makeAddr("agent");
    address internal attacker = makeAddr("attacker");
    address internal friend = makeAddr("friend");
    MockERC20 internal usd;
    MockERC20 internal omega;
    MockERC20 internal junk; // never capped
    MockSwapRouter internal router;
    MockBridge internal bridge;
    OmegaAgentWalletFactory internal factory;
    W internal w;

    uint128 internal constant ETH_TX = 1 ether;
    uint128 internal constant ETH_DAY = 3 ether;
    uint128 internal constant USD_TX = 100e6;
    uint128 internal constant USD_DAY = 250e6;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        usd = new MockERC20("USD", "USD", 6);
        omega = new MockERC20("Omega", "OMEGA", 18);
        junk = new MockERC20("Junk", "JUNK", 18);
        router = new MockSwapRouter();
        bridge = new MockBridge();
        factory = new OmegaAgentWalletFactory();
        w = W(payable(factory.createWallet(owner, bytes32("s1"), _policy())));
        vm.deal(address(w), 10 ether);
        usd.mint(address(w), 1_000e6);
        junk.mint(address(w), 1_000e18);
    }

    function _policy() internal view returns (W.Policy memory p) {
        p.agents = new W.AgentConfig[](1);
        p.agents[0] = W.AgentConfig(agent, uint64(block.timestamp + 30 days));
        p.caps = new W.CapConfig[](2);
        p.caps[0] = W.CapConfig(address(0), ETH_TX, ETH_DAY, 1 days);
        p.caps[1] = W.CapConfig(address(usd), USD_TX, USD_DAY, 1 days);
        p.rules = new W.Rule[](2);
        p.rules[0] = W.Rule(address(router), MockSwapRouter.swap.selector, 1, true, 0, 8);
        p.rules[1] = W.Rule(address(bridge), MockBridge.deposit.selector, 2, false, 0, 0);
        p.spenders = new address[](2);
        p.spenders[0] = address(router);
        p.spenders[1] = address(bridge);
        p.recipients = new address[](1);
        p.recipients[0] = owner;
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

    function _exec(W.Call[] memory cs) internal {
        vm.prank(agent);
        w.execute(cs);
    }
}

contract OmegaAgentWalletTest is AgentWalletBase {
    // ------------------------------------------------------------------------------------------------ happy paths
    function test_ethSwapWithinCap() public {
        _exec(_one(_ethSwapCall(0.5 ether)));
        assertEq(address(w).balance, 9.5 ether);
        assertEq(omega.balanceOf(address(w)), 1 ether);
        (uint256 perTx, uint256 inWindow, uint64 resetsAt) = w.remaining(address(0));
        assertEq(inWindow, 2.5 ether);
        assertEq(perTx, 1 ether);
        assertEq(resetsAt, block.timestamp + 1 days);
    }

    function test_tokenSwapApproveExactInOneBatch() public {
        _exec(_usdSwap(50e6, 50e6, address(w)));
        assertEq(usd.balanceOf(address(w)), 950e6);
        assertEq(usd.allowance(address(w), address(router)), 0);
        (, uint256 left,) = w.remaining(address(usd));
        assertEq(left, 200e6);
    }

    function test_bridgeToAllowlistedRecipient() public {
        MockBridge.Dep memory d = MockBridge.Dep(owner, address(usd), 80e6, 8453);
        _exec(
            _two(
                W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(bridge), 80e6))),
                W.Call(address(bridge), 0, abi.encodeCall(MockBridge.deposit, (d, 10, 0)))
            )
        );
        assertEq(usd.balanceOf(address(bridge)), 80e6);
    }

    function test_bridgeToStrangerRefused() public {
        MockBridge.Dep memory d = MockBridge.Dep(attacker, address(usd), 80e6, 8453);
        W.Call[] memory cs = _two(
            W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(bridge), 80e6))),
            W.Call(address(bridge), 0, abi.encodeCall(MockBridge.deposit, (d, 10, 0)))
        );
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, attacker));
        w.execute(cs);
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

    // ------------------------------------------------------------------------------------------------ caps
    function test_overTxCapEth() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 1.5 ether, ETH_TX));
        w.execute(_one(_ethSwapCall(1.5 ether)));
    }

    function test_overPeriodCapAcrossBatches() public {
        _exec(_one(_ethSwapCall(1 ether)));
        _exec(_one(_ethSwapCall(1 ether)));
        _exec(_one(_ethSwapCall(1 ether)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(0), 1, 0));
        w.execute(_one(W.Call(owner, 1, "")));
        vm.warp(block.timestamp + 1 days);
        _exec(_one(_ethSwapCall(1 ether)));
        assertEq(address(w).balance, 6 ether);
    }

    function test_batchIsOneTransactionForTheTxCap() public {
        // two 0.6 ETH swaps in one batch = 1.2 ETH > 1 ETH per transaction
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

    // ------------------------------------------------------------------------------------------------ policy cannot be changed by the agent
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
        vm.stopPrank();
    }

    function test_unknownCallRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallNotAllowed.selector, 0, address(junk), MockERC20.mint.selector));
        w.execute(_one(W.Call(address(junk), 0, abi.encodeCall(MockERC20.mint, (agent, 1)))));
    }

    // ------------------------------------------------------------------------------------------------ approvals
    function test_approveToStrangerRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.SpenderNotAllowed.selector, 0, attacker));
        w.execute(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (attacker, 1)))));
    }

    function test_leftoverAllowanceRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AllowanceLeft.selector, address(usd), address(router), 10e6));
        w.execute(_usdSwap(60e6, 50e6, address(w)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AllowanceLeft.selector, address(usd), address(router), 1e30));
        w.execute(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(router), 1e30)))));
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
        router.setPullExtra(60e6); // approve 110, swap 50 + pulls 60 = 110 > 100 per tx
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(usd), 110e6, USD_TX));
        w.execute(_usdSwap(110e6, 50e6, address(w)));
    }

    function test_approveThenPullLaterImpossible() public {
        // the only way an approval outlives a batch is the owner's own call
        MaliciousTarget m = new MaliciousTarget();
        m.set(w, 5);
        vm.startPrank(owner);
        w.setSpender(address(m), true);
        w.setRule(W.Rule(address(m), MaliciousTarget.poke.selector, 0, false, 0, 0));
        vm.stopPrank();
        // approve m for 1000, m pulls 1000 in the same batch: over the per-tx cap
        W.Call[] memory cs = _two(
            W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(m), 1000e6))),
            W.Call(address(m), 0, abi.encodeCall(MaliciousTarget.poke, (address(usd), 1000e6)))
        );
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(usd), 1000e6, USD_TX));
        w.execute(cs);
        // approve without pulling: leftover refused
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AllowanceLeft.selector, address(usd), address(m), 1000e6));
        w.execute(_one(cs[0]));
        assertEq(usd.allowance(address(w), address(m)), 0);
    }

    // ------------------------------------------------------------------------------------------------ recipients and calldata
    function test_swapOutputMustComeBack() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, attacker));
        w.execute(_usdSwap(50e6, 50e6, attacker));
        // even an allowlisted recipient is not accepted for a Self rule
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 1, owner));
        w.execute(_usdSwap(50e6, 50e6, owner));
    }

    function test_plainEthToStrangerRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, attacker));
        w.execute(_one(W.Call(attacker, 0.1 ether, "")));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, attacker));
        w.execute(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.transfer, (attacker, 1)))));
    }

    function test_dirtyOrShortCalldataRefused() public {
        bytes memory good =
            abi.encodeCall(MockSwapRouter.swap, (_q(address(0), address(omega), 0.1 ether, address(w)), ""));
        // recipient word: 4 + 0x40 (tuple offset) + 8*32
        bytes memory dirty = bytes.concat(good);
        dirty[4 + 0x40 + 8 * 32] = 0x01;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.BadCalldata.selector, 0));
        w.execute(_one(W.Call(address(router), 0.1 ether, dirty)));
        // tuple offset pointing past the end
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
    }

    function test_valueOnApproveRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.ValueNotAllowed.selector, 0));
        w.execute(_one(W.Call(address(usd), 1, abi.encodeCall(MockERC20.approve, (address(router), 0)))));
    }

    // ------------------------------------------------------------------------------------------------ reentrancy and malicious targets
    function _mal(uint8 mode) internal returns (MaliciousTarget m) {
        m = new MaliciousTarget();
        m.set(w, mode);
        vm.prank(owner);
        w.setRule(W.Rule(address(m), MaliciousTarget.poke.selector, 0, false, 0, 0));
    }

    function test_reenterExecute() public {
        MaliciousTarget m = _mal(1);
        vm.prank(owner);
        w.setAgent(address(m), uint64(block.timestamp + 1 days)); // even as an agent itself
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.Reentrancy.selector)));
        w.execute(_one(W.Call(address(m), 0, abi.encodeCall(MaliciousTarget.poke, (address(0), 0)))));
    }

    function test_targetCannotUseOwnerFunctions() public {
        MaliciousTarget m2 = _mal(2);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.NotOwner.selector)));
        w.execute(_one(W.Call(address(m2), 0, abi.encodeCall(MaliciousTarget.poke, (address(0), 0)))));
        MaliciousTarget m3 = _mal(3);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.CallFailed.selector, 0, abi.encodeWithSelector(W.NotOwner.selector)));
        w.execute(_one(W.Call(address(m3), 0, abi.encodeCall(MaliciousTarget.poke, (address(0), 0)))));
    }

    function test_ethValueToTargetCounts() public {
        MaliciousTarget m = _mal(0);
        _exec(_one(W.Call(address(m), 1 ether, abi.encodeCall(MaliciousTarget.poke, (address(0), 0)))));
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, 2 ether);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 1 ether + 1, ETH_TX));
        w.execute(_one(W.Call(address(m), 1 ether + 1, abi.encodeCall(MaliciousTarget.poke, (address(0), 0)))));
    }

    function test_ethReturnedInBatchIsNetted() public {
        // the target sends the ETH straight back: the wallet lost nothing, nothing is charged
        MaliciousTarget m = _mal(4);
        _exec(_one(W.Call(address(m), 1 ether, abi.encodeCall(MaliciousTarget.poke, (address(0), 0)))));
        assertEq(address(w).balance, 10 ether);
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, ETH_DAY);
    }

    // ------------------------------------------------------------------------------------------------ expiry, revoke, pause
    function test_expiredAgentRefused() public {
        vm.warp(block.timestamp + 30 days + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AgentExpired.selector, agent, uint64(1_800_000_000 + 30 days)));
        w.execute(_one(_ethSwapCall(0.1 ether)));
    }

    function test_revokedAgentRefused() public {
        vm.prank(owner);
        w.revokeAgent(agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, agent));
        w.execute(_one(_ethSwapCall(0.1 ether)));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, attacker));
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

    function test_policyViewsAndLimits() public view {
        (address[] memory a, uint64[] memory u) = w.agents();
        assertEq(a.length, 1);
        assertEq(a[0], agent);
        assertGt(u[0], block.timestamp);
        assertEq(w.cappedAssets().length, 1);
        assertEq(w.rules().length, 2);
        assertEq(w.spenders().length, 2);
        assertEq(w.recipients()[0], owner);
        assertTrue(w.isActiveAgent(agent));
    }

    function test_badConfigRefused() public {
        vm.startPrank(owner);
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(W.Rule(address(usd), MockERC20.approve.selector, 0, false, 0, 0));
        vm.expectRevert(W.BadConfig.selector);
        w.setRule(W.Rule(address(w), W.setCap.selector, 0, false, 0, 0));
        vm.expectRevert(W.BadConfig.selector);
        w.setCap(address(usd), 2, 1, 1 days);
        vm.expectRevert(W.BadConfig.selector);
        w.setCap(address(usd), 1, 1, 1 minutes);
        vm.expectRevert(W.BadConfig.selector);
        w.setAgent(agent, uint64(block.timestamp));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------------------------------------ factory
    function test_factoryPredictAndRegistry() public {
        W.Policy memory p = _policy();
        address pred = factory.predictWallet(friend, bytes32("x"), p);
        address got = factory.createWallet(friend, bytes32("x"), p);
        assertEq(pred, got);
        assertTrue(factory.isWallet(got));
        assertTrue(factory.isWallet(address(w)));
        assertEq(W(payable(got)).owner(), friend);
        vm.expectRevert(abi.encodeWithSelector(OmegaAgentWalletFactory.AlreadyExists.selector, got));
        factory.createWallet(friend, bytes32("x"), p);
        // the same salt for another owner is another address
        assertTrue(factory.predictWallet(attacker, bytes32("x"), p) != got);
        // the factory has no admin surface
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
        console2.log("AgentWalletGas createWallet", createGas);
        console2.log("AgentWalletGas execute ETH swap (mock venue)", ethSwap);
        console2.log("AgentWalletGas execute approve+token swap (mock venue)", tokSwap);
        assertLt(createGas, 1 << 23);
        assertLt(ethSwap, 1 << 20);
    }

    // ------------------------------------------------------------------------------------------------ fuzz
    /// Any sequence of spends and time jumps: within one window the agent never moves more than perPeriod, and no
    /// single batch moves more than perTx.
    function testFuzz_capsNeverExceeded(uint96[12] calldata amts, uint32[12] calldata gaps) public {
        uint256 windowStart = 0;
        uint256 spentInWindow = 0;
        for (uint256 i = 0; i < 12; ++i) {
            vm.warp(block.timestamp + (gaps[i] % 20 hours));
            uint256 amt = bound(uint256(amts[i]), 1, 2 ether);
            uint256 b0 = address(w).balance;
            vm.prank(agent);
            (bool ok,) = address(w).call(abi.encodeCall(W.execute, (_one(W.Call(owner, amt, "")))));
            uint256 out = b0 - address(w).balance;
            if (!ok) {
                assertEq(out, 0);
                continue;
            }
            assertLe(out, ETH_TX);
            if (block.timestamp >= windowStart + 1 days) {
                windowStart = block.timestamp;
                spentInWindow = 0;
            }
            spentInWindow += out;
            assertLe(spentInWindow, ETH_DAY);
            (,,, uint64 ws, uint128 sp) = w.cap(address(0));
            assertEq(ws, windowStart);
            assertEq(sp, spentInWindow);
        }
    }

    function testFuzz_agentCallsToWalletAlwaysRefused(bytes calldata data, uint96 value) public {
        uint64 n = w.policyNonce();
        vm.prank(agent);
        vm.expectRevert(W.SelfCall.selector);
        w.execute(_one(W.Call(address(w), value, data)));
        assertEq(w.policyNonce(), n);
    }

    function testFuzz_strangerSpenderRefused(address spender, uint256 amount) public {
        vm.assume(spender != address(router) && spender != address(bridge));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.SpenderNotAllowed.selector, 0, spender));
        w.execute(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (spender, amount)))));
    }
}
