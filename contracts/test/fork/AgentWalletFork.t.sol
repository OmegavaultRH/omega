// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../src/dex/OmegaSwapRouter.sol";
import {OmegaAgentWallet as W} from "../../src/agents/OmegaAgentWallet.sol";
import {OmegaAgentWalletFactory} from "../../src/agents/OmegaAgentWalletFactory.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

/// FORK TEST — an agent wallet buys $OMEGA with ETH through the LIVE Omega swap router on Robinhood Chain (4663),
/// within its cap, and is refused above it. Synthetic owner and agent, no keys; nothing leaves the local EVM.
/// Opt-in: OMEGA_FORK=1 forge test --match-contract AgentWalletFork -vv
contract AgentWalletFork is Test {
    R internal constant SR = R(payable(0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b));
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant OMEGA = 0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant PONS_V3_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;

    bool internal forked;
    address internal owner = makeAddr("agent-wallet-owner");
    address internal agent = makeAddr("agent-wallet-agent");
    W internal w;
    OmegaAgentWalletFactory internal factory;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663, "not 4663");
        forked = true;
        factory = new OmegaAgentWalletFactory();
        W.Policy memory p;
        p.agents = new W.AgentConfig[](1);
        p.agents[0] = W.AgentConfig(agent, uint64(block.timestamp + 7 days));
        p.caps = new W.CapConfig[](1);
        p.caps[0] = W.CapConfig(address(0), 0.002 ether, 0.005 ether, 1 days);
        p.rules = new W.Rule[](2);
        p.rules[0] = W.Rule(address(SR), R.swap.selector, 1, true, 0, 8);
        p.rules[1] = W.Rule(address(SR), R.swapToEth.selector, 1, true, 0, 8);
        p.spenders = new address[](1);
        p.spenders[0] = address(SR);
        p.recipients = new address[](1);
        p.recipients[0] = owner;
        uint256 g = gasleft();
        w = W(payable(factory.createWallet(owner, bytes32("fork"), p)));
        console2.log("AgentWalletGas fork createWallet", g - gasleft());
        vm.deal(address(w), 0.05 ether);
    }

    /// ETH -> $OMEGA through the Pons v3 hook pool on Uniswap v4: one hop (native ETH / OMEGA, fee 0, tick spacing
    /// 200, Pons v3 hook, zeroForOne), the route the Omega app and the MCP quote.
    function _buy(uint256 amt, uint256 nonce) internal view returns (W.Call[] memory cs) {
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = U.Leg({
            kind: 1,
            venue: POOL_MANAGER,
            tokenIn: WETH,
            tokenOut: OMEGA,
            data: abi.encode(
                uint256(0x20), uint256(1), address(0), OMEGA, uint256(0), uint256(200), PONS_V3_HOOK, uint256(1)
            )
        });
        U.UniversalSwapQuote memory q;
        q.user = address(w);
        q.tokenIn = WETH;
        q.tokenOut = OMEGA;
        q.amountIn = amt;
        q.legs = legs;
        (, q.feeToken) = SR.feeSideFor(WETH, address(0), OMEGA);
        q.feeBps = SR.currentFeeBps(WETH, OMEGA);
        q.minAmountOut = 1;
        q.recipient = address(w);
        q.nonce = uint256(keccak256("agent-wallet-fork")) + nonce;
        q.deadline = uint64(block.timestamp + 10 minutes);
        cs = new W.Call[](1);
        cs[0] = W.Call(address(SR), amt, abi.encodeCall(R.swap, (q, "")));
    }

    function test_fork_agentBuysOmegaWithinCap_thenRefusedOverCap() public onlyFork {
        W.Call[] memory cs = _buy(0.001 ether, 1);
        vm.prank(agent);
        uint256 g = gasleft();
        w.execute(cs);
        uint256 used = g - gasleft();
        console2.log("AgentWalletGas fork execute ETH->OMEGA swap", used);
        assertLt(used, 1 << 24, "far below the Base per-transaction gas cap");
        uint256 got = IERC20Bal(OMEGA).balanceOf(address(w));
        console2.log("OMEGA received", got);
        assertGt(got, 0);
        assertEq(address(w).balance, 0.049 ether);
        (uint256 perTx, uint256 left,) = w.remaining(address(0));
        assertEq(left, 0.004 ether);
        assertEq(perTx, 0.002 ether);

        // over the per-transaction cap: refused before anything leaves
        W.Call[] memory big = _buy(0.003 ether, 2);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 0.003 ether, 0.002 ether));
        w.execute(big);

        // spend the window, then the next swap is over the period cap
        W.Call[] memory c3 = _buy(0.002 ether, 3);
        W.Call[] memory c4 = _buy(0.002 ether, 4);
        W.Call[] memory c5 = _buy(0.001 ether, 5);
        vm.prank(agent);
        w.execute(c3);
        vm.prank(agent);
        w.execute(c4);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(0), 0.001 ether, 0));
        w.execute(c5);

        // the output can only come back to the wallet
        W.Call[] memory away = _buy(0.001 ether, 6);
        U.UniversalSwapQuote memory q;
        (q,) = abi.decode(_args(away[0].data), (U.UniversalSwapQuote, bytes));
        q.recipient = owner;
        away[0].data = abi.encodeCall(R.swap, (q, ""));
        vm.warp(block.timestamp + 1 days);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, owner));
        w.execute(away);

        // the owner takes everything back
        vm.startPrank(owner);
        w.withdraw(OMEGA, owner, IERC20Bal(OMEGA).balanceOf(address(w)));
        w.withdraw(address(0), owner, address(w).balance);
        vm.stopPrank();
        assertEq(address(w).balance, 0);
    }

    function _args(bytes memory d) internal pure returns (bytes memory a) {
        a = new bytes(d.length - 4);
        for (uint256 i = 0; i < a.length; ++i) a[i] = d[i + 4];
    }
}
