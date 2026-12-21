// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {OmegaAgentWallet as W} from "../../src/agents/OmegaAgentWallet.sol";
import {OmegaAgentWalletFactory} from "../../src/agents/OmegaAgentWalletFactory.sol";
import {MQuote, MockSwapRouter, MaliciousTarget} from "./AgentWalletMocks.sol";

/// Random agent actions (swaps, approvals of any size to any spender, transfers to anyone, plain ETH, calls to the
/// wallet, a malicious target that tries to pull with a leftover allowance) and time jumps. Ghost accounting from
/// balances only: what left the wallet in each window.
contract AgentHandler is Test {
    W public w;
    MockERC20 public usd;
    MockERC20 public omega;
    MockSwapRouter public router;
    MaliciousTarget public mal;
    address public agent;
    address public owner;

    uint256 public ethWindowStart;
    uint256 public ethOutInWindow;
    uint256 public maxEthOutInWindow;
    uint256 public maxEthOutInTx;
    uint256 public usdWindowStart;
    uint256 public usdOutInWindow;
    uint256 public maxUsdOutInWindow;
    uint256 public maxUsdOutInTx;
    uint256 public successes;

    constructor(W w_, MockERC20 u, MockERC20 o, MockSwapRouter r, MaliciousTarget m, address a, address own) {
        w = w_;
        usd = u;
        omega = o;
        router = r;
        mal = m;
        agent = a;
        owner = own;
    }

    function warp(uint32 s) external {
        vm.warp(block.timestamp + (s % 6 hours));
    }

    function swapEth(uint96 amt, bool toSelf) external {
        amt = uint96(bound(amt, 1, 1.2 ether));
        MQuote memory q = _q(address(0), amt, toSelf ? address(w) : address(0xBEEF));
        _run(_one(W.Call(address(router), amt, abi.encodeCall(MockSwapRouter.swap, (q, "")))));
    }

    function swapUsd(uint96 approveAmt, uint96 amt, uint96 extra) external {
        amt = uint96(bound(amt, 1, 400e6));
        approveAmt = uint96(bound(approveAmt, 0, 500e6));
        router.setPullExtra(bound(extra, 0, 50e6));
        W.Call[] memory cs = new W.Call[](2);
        cs[0] = W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(router), approveAmt)));
        cs[1] = W.Call(address(router), 0, abi.encodeCall(MockSwapRouter.swap, (_q(address(usd), amt, address(w)), "")));
        _run(cs);
        router.setPullExtra(0);
    }

    function approveAndPull(uint96 amt, bool pull) external {
        amt = uint96(bound(amt, 1, 500e6));
        W.Call[] memory cs = new W.Call[](pull ? 2 : 1);
        cs[0] = W.Call(address(usd), 0, abi.encodeCall(MockERC20.approve, (address(mal), amt)));
        if (pull) cs[1] = W.Call(address(mal), 0, abi.encodeCall(MaliciousTarget.poke, (address(usd), amt)));
        _run(cs);
        // try to pull later with whatever allowance is left (must be none)
        if (usd.allowance(address(w), address(mal)) > 0) revert("allowance outlived the batch");
    }

    function sendEth(uint96 amt, address to, bool toOwner) external {
        amt = uint96(bound(amt, 1, 1.2 ether));
        _run(_one(W.Call(toOwner || to == address(w) ? owner : to, amt, "")));
    }

    function sendUsd(uint96 amt, address to, bool toOwner) external {
        amt = uint96(bound(amt, 1, 120e6));
        _run(_one(W.Call(address(usd), 0, abi.encodeCall(MockERC20.transfer, (toOwner ? owner : to, amt)))));
    }

    function callWallet(bytes calldata data) external {
        _run(_one(W.Call(address(w), 0, data)));
    }

    function _run(W.Call[] memory cs) internal {
        uint256 e0 = address(w).balance;
        uint256 u0 = usd.balanceOf(address(w));
        vm.prank(agent);
        (bool ok,) = address(w).call(abi.encodeCall(W.execute, (cs)));
        uint256 eOut = e0 > address(w).balance ? e0 - address(w).balance : 0;
        uint256 uOut = u0 > usd.balanceOf(address(w)) ? u0 - usd.balanceOf(address(w)) : 0;
        if (!ok) {
            require(eOut == 0 && uOut == 0, "reverted batch moved funds");
            return;
        }
        ++successes;
        if (eOut > 0) {
            if (block.timestamp >= ethWindowStart + 1 days) (ethWindowStart, ethOutInWindow) = (block.timestamp, 0);
            ethOutInWindow += eOut;
            if (ethOutInWindow > maxEthOutInWindow) maxEthOutInWindow = ethOutInWindow;
            if (eOut > maxEthOutInTx) maxEthOutInTx = eOut;
        }
        if (uOut > 0) {
            if (block.timestamp >= usdWindowStart + 1 days) (usdWindowStart, usdOutInWindow) = (block.timestamp, 0);
            usdOutInWindow += uOut;
            if (usdOutInWindow > maxUsdOutInWindow) maxUsdOutInWindow = usdOutInWindow;
            if (uOut > maxUsdOutInTx) maxUsdOutInTx = uOut;
        }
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

contract OmegaAgentWalletInvariant is Test {
    W internal w;
    AgentHandler internal h;
    MockERC20 internal usd;
    address internal owner = makeAddr("owner");
    address internal agent = makeAddr("agent");
    uint64 internal nonce0;

    function setUp() public {
        vm.warp(1_800_000_000);
        usd = new MockERC20("USD", "USD", 6);
        MockERC20 omega = new MockERC20("Omega", "OMEGA", 18);
        MockSwapRouter router = new MockSwapRouter();
        MaliciousTarget mal = new MaliciousTarget();
        OmegaAgentWalletFactory f = new OmegaAgentWalletFactory();
        W.Policy memory p;
        p.agents = new W.AgentConfig[](1);
        p.agents[0] = W.AgentConfig(agent, uint64(block.timestamp + 3650 days));
        p.caps = new W.CapConfig[](2);
        p.caps[0] = W.CapConfig(address(0), 1 ether, 3 ether, 1 days);
        p.caps[1] = W.CapConfig(address(usd), 100e6, 250e6, 1 days);
        p.rules = new W.Rule[](2);
        p.rules[0] = W.Rule(address(router), MockSwapRouter.swap.selector, 1, true, 0, 8);
        p.rules[1] = W.Rule(address(mal), MaliciousTarget.poke.selector, 0, false, 0, 0);
        p.spenders = new address[](2);
        p.spenders[0] = address(router);
        p.spenders[1] = address(mal);
        p.recipients = new address[](1);
        p.recipients[0] = owner;
        w = W(payable(f.createWallet(owner, 0, p)));
        mal.set(w, 5);
        vm.deal(address(w), 1_000 ether);
        usd.mint(address(w), 1_000_000e6);
        h = new AgentHandler(w, usd, omega, router, mal, agent, owner);
        nonce0 = w.policyNonce();
        targetContract(address(h));
    }

    function invariant_ethCapsHold() public view {
        assertLe(h.maxEthOutInTx(), 1 ether);
        assertLe(h.maxEthOutInWindow(), 3 ether);
    }

    function invariant_usdCapsHold() public view {
        assertLe(h.maxUsdOutInTx(), 100e6);
        assertLe(h.maxUsdOutInWindow(), 250e6);
    }

    function invariant_policyUnchangedByAgent() public view {
        assertEq(w.policyNonce(), nonce0);
        assertEq(w.owner(), owner);
        (uint128 perTx, uint128 perPeriod,,,) = w.cap(address(0));
        assertEq(perTx, 1 ether);
        assertEq(perPeriod, 3 ether);
    }

    function invariant_noAllowanceLeft() public view {
        assertEq(usd.allowance(address(w), address(h.router())), 0);
        assertEq(usd.allowance(address(w), address(h.mal())), 0);
    }

    /// The run did exercise the caps (some batches went through and spent).
    function afterInvariant() public view {
        assertGt(h.successes(), 0);
        assertGt(h.maxEthOutInTx() + h.maxUsdOutInTx(), 0);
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
