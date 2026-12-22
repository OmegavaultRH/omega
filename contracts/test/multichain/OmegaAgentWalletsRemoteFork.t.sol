// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Test.sol";
import {RemoteChainFork} from "./RemoteChainFork.sol";
import {OmegaAgentWallet as W1} from "../../src/agents/OmegaAgentWallet.sol";
import {OmegaAgentWalletFactory} from "../../src/agents/OmegaAgentWalletFactory.sol";
import {OmegaAgentWalletV2 as W2} from "../../src/agents/OmegaAgentWalletV2.sol";
import {OmegaAgentWalletFactoryV2} from "../../src/agents/OmegaAgentWalletFactoryV2.sol";

interface IUsdc3009 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address, bytes32) external view returns (bool);
    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

/// @title Agent wallets v1 and v2 on a fork of a remote chain (Base, Arbitrum One, OP Mainnet, Ethereum)
/// @notice Deploys both factories (the unmodified contracts the agent wallet plans deploy), creates a wallet with each,
///         and runs against the chain's real USDC (Circle FiatToken, EIP-3009): an ETH and a USDC send within the caps,
///         a send above the per-transaction cap (refused), a v2 request above the caps approved by the owner, and a
///         v2 x402 payment: the agent registers the transferWithAuthorization, signs its digest, and a third party
///         (the facilitator) settles it on the real USDC contract through the wallet's ERC-1271. Every step's gas is
///         logged and checked against the chain's per-transaction cap (2^24 on Base, OP Mainnet and Ethereum).
///         OMEGA_FORK=1 OMEGA_REMOTE_CHAIN=<base|arbitrum|optimism|ethereum> [OMEGA_FORK_RPC=<rpc>] \
///           forge test --match-path test/multichain/OmegaAgentWalletsRemoteFork.t.sol -vv
contract OmegaAgentWalletsRemoteForkTest is RemoteChainFork {
    bool internal forked;
    RemoteChain internal c;
    address internal owner = makeAddr("aw-owner");
    address internal agent;
    uint256 internal agentKey;
    address internal payee = makeAddr("aw-payee");
    address internal facilitator = makeAddr("aw-facilitator");

    uint128 internal constant ETH_TX = 0.01 ether;
    uint128 internal constant ETH_DAY = 0.05 ether;
    uint128 internal constant USD_TX = 100e6;
    uint128 internal constant USD_DAY = 250e6;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        c = _forkRemote();
        forked = true;
        (agent, agentKey) = makeAddrAndKey("aw-agent");
        vm.deal(owner, 1 ether);
        vm.deal(agent, 1 ether);
        vm.deal(facilitator, 1 ether);
    }

    // ------------------------------------------------------------------------------------------------ helpers
    function _gas(string memory step, uint256 used) internal view {
        console2.log(string.concat(c.name, " | ", step, " | gas"), used);
        assertLt(used, c.txGasCap, string.concat(step, ": above the chain's per-transaction gas cap"));
    }

    function _policy1() internal view returns (W1.Policy memory p) {
        p.agents = new W1.AgentConfig[](1);
        p.agents[0] = W1.AgentConfig(agent, uint64(block.timestamp + 30 days));
        p.caps = new W1.CapConfig[](2);
        p.caps[0] = W1.CapConfig(address(0), ETH_TX, ETH_DAY, 1 days);
        p.caps[1] = W1.CapConfig(c.usdc, USD_TX, USD_DAY, 1 days);
        p.recipients = new address[](2);
        p.recipients[0] = owner;
        p.recipients[1] = payee;
    }

    function _policy2() internal view returns (W2.Policy memory p) {
        p.agents = new W2.AgentConfig[](1);
        p.agents[0] = W2.AgentConfig(agent, uint64(block.timestamp + 30 days));
        p.caps = new W2.CapConfig[](2);
        p.caps[0] = W2.CapConfig(address(0), ETH_TX, ETH_DAY, 1 days);
        p.caps[1] = W2.CapConfig(c.usdc, USD_TX, USD_DAY, 1 days);
        p.recipients = new address[](2);
        p.recipients[0] = owner;
        p.recipients[1] = payee;
    }

    function _usdcTransfer(uint256 amt) internal view returns (bytes memory) {
        return abi.encodeCall(IUsdc3009.transfer, (payee, amt));
    }

    // ------------------------------------------------------------------------------------------------ v1
    function test_v1_factory_wallet_sends_and_caps() public onlyFork {
        uint256 g = gasleft();
        OmegaAgentWalletFactory f1 = new OmegaAgentWalletFactory();
        _gas("v1 factory deploy", g - gasleft());

        W1.Policy memory p = _policy1();
        address predicted = f1.predictWallet(owner, bytes32("fork-v1"), p);
        g = gasleft();
        vm.prank(owner);
        W1 w = W1(payable(f1.createWallet(owner, bytes32("fork-v1"), p)));
        _gas("v1 createWallet", g - gasleft());
        assertEq(address(w), predicted);
        assertEq(w.owner(), owner);

        vm.deal(address(w), 1 ether);
        deal(c.usdc, address(w), 1_000e6);

        W1.Call[] memory cs = new W1.Call[](1);
        cs[0] = W1.Call(payee, 0.005 ether, "");
        g = gasleft();
        vm.prank(agent);
        w.execute(cs);
        _gas("v1 ETH send in cap", g - gasleft());
        assertEq(payee.balance, 0.005 ether);

        cs[0] = W1.Call(c.usdc, 0, _usdcTransfer(40e6));
        g = gasleft();
        vm.prank(agent);
        w.execute(cs);
        _gas("v1 USDC send in cap", g - gasleft());
        assertEq(IUsdc3009(c.usdc).balanceOf(payee), 40e6);

        cs[0] = W1.Call(c.usdc, 0, _usdcTransfer(USD_TX + 1));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W1.OverTxCap.selector, c.usdc, uint256(USD_TX) + 1, uint256(USD_TX)));
        w.execute(cs);
        cs[0] = W1.Call(payee, ETH_TX + 1, "");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W1.OverTxCap.selector, address(0), uint256(ETH_TX) + 1, uint256(ETH_TX)));
        w.execute(cs);
        // an outsider is not an agent
        cs[0] = W1.Call(payee, 1, "");
        vm.prank(facilitator);
        vm.expectRevert(abi.encodeWithSelector(W1.NotAgent.selector, facilitator));
        w.execute(cs);
    }

    // ------------------------------------------------------------------------------------------------ v2
    function _v2() internal returns (W2 w) {
        uint256 g = gasleft();
        OmegaAgentWalletFactoryV2 f2 = new OmegaAgentWalletFactoryV2();
        _gas("v2 factory deploy", g - gasleft());
        W2.Policy memory p = _policy2();
        address predicted = f2.predictWallet(owner, bytes32("fork-v2"), p);
        g = gasleft();
        vm.prank(owner);
        w = W2(payable(f2.createWallet(owner, bytes32("fork-v2"), p)));
        _gas("v2 createWallet", g - gasleft());
        assertEq(address(w), predicted);
        vm.deal(address(w), 1 ether);
        deal(c.usdc, address(w), 1_000e6);
    }

    function test_v2_sends_caps_and_owner_approved_request() public onlyFork {
        W2 w = _v2();
        W2.Call[] memory cs = new W2.Call[](1);
        cs[0] = W2.Call(payee, 0.005 ether, "");
        uint256 g = gasleft();
        vm.prank(agent);
        w.execute(cs);
        _gas("v2 ETH send in cap", g - gasleft());
        assertEq(payee.balance, 0.005 ether);

        cs[0] = W2.Call(c.usdc, 0, _usdcTransfer(40e6));
        g = gasleft();
        vm.prank(agent);
        w.execute(cs);
        _gas("v2 USDC send in cap", g - gasleft());
        assertEq(IUsdc3009(c.usdc).balanceOf(payee), 40e6);

        cs[0] = W2.Call(c.usdc, 0, _usdcTransfer(200e6));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W2.OverTxCap.selector, c.usdc, uint256(200e6), uint256(USD_TX)));
        w.execute(cs);

        // Above the caps: the agent asks, only the owner can run it; nothing is charged.
        g = gasleft();
        vm.prank(agent);
        bytes32 h = w.propose(cs, uint64(block.timestamp + 1 hours));
        _gas("v2 propose above the caps", g - gasleft());
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSignature("NotOwner()"));
        w.approveProposal(h, cs);
        g = gasleft();
        vm.prank(owner);
        w.approveProposal(h, cs);
        _gas("v2 owner approves the request", g - gasleft());
        assertEq(IUsdc3009(c.usdc).balanceOf(payee), 240e6);
        (, uint256 inWindow,) = w.remaining(c.usdc);
        assertEq(inWindow, USD_DAY - 40e6, "an approved request is not charged against the caps");
        vm.prank(owner);
        vm.expectRevert();
        w.approveProposal(h, cs); // once
    }

    function test_v2_x402_payment_settles_on_real_usdc() public onlyFork {
        W2 w = _v2();
        IUsdc3009 usdc = IUsdc3009(c.usdc);
        uint256 value = 10_000; // 0.01 USDC
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 5 minutes;
        if (validBefore > w.paymentDeadline(c.usdc)) validBefore = w.paymentDeadline(c.usdc);
        bytes32 nonce = keccak256(abi.encode("x402", c.chainId));

        uint256 g = gasleft();
        vm.prank(agent);
        bytes32 d = w.authorizePayment(c.usdc, payee, value, validAfter, validBefore, nonce);
        _gas("v2 x402 authorizePayment", g - gasleft());
        // The digest is the token's own EIP-712 TransferWithAuthorization digest (the real USDC domain).
        bytes32 sh = keccak256(
            abi.encode(
                keccak256(
                    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                address(w),
                payee,
                value,
                validAfter,
                validBefore,
                nonce
            )
        );
        assertEq(d, keccak256(abi.encodePacked(hex"1901", usdc.DOMAIN_SEPARATOR(), sh)));

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, d);
        bytes memory sig = abi.encodePacked(r, s, v);
        assertEq(w.isValidSignature(d, sig), bytes4(0x1626ba7e));

        // The same signature for a larger amount is refused by the real USDC (the wallet never registered that digest).
        vm.prank(facilitator);
        vm.expectRevert();
        usdc.transferWithAuthorization(address(w), payee, value + 1, validAfter, validBefore, nonce, sig);

        g = gasleft();
        vm.prank(facilitator);
        usdc.transferWithAuthorization(address(w), payee, value, validAfter, validBefore, nonce, sig);
        _gas("x402 settle (facilitator, real USDC)", g - gasleft());
        assertEq(usdc.balanceOf(payee), value);
        assertTrue(usdc.authorizationState(address(w), nonce));
        // replay refused by the token
        vm.prank(facilitator);
        vm.expectRevert();
        usdc.transferWithAuthorization(address(w), payee, value, validAfter, validBefore, nonce, sig);
    }
}
