// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";
import {
    IAcrossSpokePoolV3,
    IL2GatewayRouterOut,
    IArbInboxRetryable,
    IL1GatewayRouterOut,
    IERC5564AnnouncerMin
} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
    function deposit() external payable;
}

/// ArbSys(0x64) stand-in for a local fork (anvil has no ArbOS precompiles). Records what the real one would turn into
/// an L2ToL1Tx: the destination, value and data.
contract ForkArbSys {
    address public lastDest;
    uint256 public lastValue;
    bytes public lastData;
    address public lastCaller;
    uint256 public n;

    function withdrawEth(address destination) external payable returns (uint256) {
        (lastDest, lastValue, lastData, lastCaller) = (destination, msg.value, "", msg.sender);
        return ++n;
    }

    function sendTxToL1(address destination, bytes calldata data) external payable returns (uint256) {
        (lastDest, lastValue, lastData, lastCaller) = (destination, msg.value, data, msg.sender);
        return ++n;
    }

    function arbBlockNumber() external view returns (uint256) {
        return block.number;
    }

    function arbChainID() external view returns (uint256) {
        return block.chainid;
    }
}

function _products(bool l1) pure returns (bytes32[] memory p, uint16[] memory b) {
    if (l1) {
        p = new bytes32[](2);
        b = new uint16[](2);
        (p[0], b[0]) = (keccak256("BRIDGE_OFFICIAL"), 10);
        (p[1], b[1]) = (keccak256("BRIDGE_ACROSS"), 10);
        return (p, b);
    }
    p = new bytes32[](4);
    b = new uint16[](4);
    (p[0], b[0]) = (keccak256("BRIDGE_OFFICIAL"), 10);
    (p[1], b[1]) = (keccak256("BRIDGE_ACROSS"), 10);
    (p[2], b[2]) = (keccak256("STEALTH_SEND"), 10);
    (p[3], b[3]) = (keccak256("PUBLIC_SEND"), 0);
}

/// FORK TEST (Robinhood Chain 4663) — the fee wrappers against the DEPLOYED Across SpokePool, L2GatewayRouter / WETH
/// gateway and ERC-5564 announcer. Local EVM only; synthetic user, no keys, nothing broadcast.
///   OMEGA_FORK=1 [OMEGA_FORK_RPC=http://127.0.0.1:8748] forge test --match-contract FeeWrappersForkL2 -vv
contract FeeWrappersForkL2Test is Test {
    address internal constant SPOKE = 0xD29C85F15DF544bA632C9E25829fd29d767d7978;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant L1_WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant L2_ROUTER = 0x1E324B9316138CA9a73F960213621AD1aaf01B89;
    address internal constant L2_WETH_GATEWAY = 0x1D187C3E2dA52D72BC9C41e3AbA0fdFa6a7bF055;
    address internal constant L1_WETH_GATEWAY = 0xF7e12b9614b509C747ab4423bC4ACF923759Cf1B;
    address internal constant ANNOUNCER = 0x55649E01B5Df198D18D95b5cc5051630cfD45564;
    bytes32 internal constant FUNDS_DEPOSITED = keccak256(
        "FundsDeposited(bytes32,bytes32,uint256,uint256,uint256,uint256,uint32,uint32,uint32,bytes32,bytes32,bytes32,bytes)"
    );
    bytes32 internal constant ANNOUNCEMENT = keccak256("Announcement(uint256,address,address,bytes,bytes)");

    bool internal forked;
    address internal user = makeAddr("fork-fee-user");
    OmegaFeeConfig internal cfg;
    OmegaFeeSink internal sink;
    OmegaAcrossFeeWrapper internal across;
    OmegaCanonicalWithdrawFeeWrapper internal cw;
    OmegaTransferFeeRouter internal tr;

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
        AssetRegistry reg = new AssetRegistry(address(this));
        FeeCollector col = new FeeCollector(address(this), reg);
        sink = new OmegaFeeSink(col, keccak256("omega.product.bridge.fast.v1"));
        (bytes32[] memory p, uint16[] memory b) = _products(false);
        cfg = new OmegaFeeConfig(makeAddr("feeOwner"), address(0), address(sink), p, b, new address[](0));
        across = new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(cfg)), address(sink), IAcrossSpokePoolV3(SPOKE));
        cw = new OmegaCanonicalWithdrawFeeWrapper(IOmegaFeeConfig(address(cfg)), address(sink), IL2GatewayRouterOut(L2_ROUTER));
        tr = new OmegaTransferFeeRouter(IOmegaFeeConfig(address(cfg)), address(sink), IERC5564AnnouncerMin(ANNOUNCER));
        vm.deal(user, 100 ether);
        vm.startPrank(user);
        IERC20F(WETH).deposit{value: 10 ether}();
        IERC20F(WETH).approve(address(across), type(uint256).max);
        IERC20F(WETH).approve(address(cw), type(uint256).max);
        vm.stopPrank();
    }

    function _p(uint256 amt) internal view returns (OmegaAcrossFeeWrapper.AcrossDeposit memory) {
        return OmegaAcrossFeeWrapper.AcrossDeposit({
            recipient: user,
            inputToken: WETH,
            outputToken: L1_WETH,
            inputAmount: amt,
            outputAmount: amt * 99 / 100,
            destinationChainId: 1,
            exclusiveRelayer: address(0),
            quoteTimestamp: uint32(block.timestamp),
            fillDeadline: uint32(block.timestamp + 1 hours),
            exclusivityDeadline: 0
        });
    }

    function _depositor(Vm.Log[] memory logs) internal pure returns (bool found, bytes32 depositor, uint256 inAmt) {
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == SPOKE && logs[i].topics[0] == FUNDS_DEPOSITED) {
                (,, inAmt) = abi.decode(logs[i].data, (bytes32, bytes32, uint256));
                return (true, logs[i].topics[3], inAmt);
            }
        }
    }

    function test_fork_across_wethDeposit_userIsDepositor() public onlyFork {
        uint256 spoke0 = IERC20F(WETH).balanceOf(SPOKE);
        vm.recordLogs();
        vm.prank(user);
        uint256 net = across.deposit(_p(1 ether), 10, uint64(block.timestamp + 600));
        (bool found, bytes32 dep, uint256 inAmt) = _depositor(vm.getRecordedLogs());
        assertTrue(found, "SpokePool emitted FundsDeposited");
        assertEq(dep, bytes32(uint256(uint160(user))), "real SpokePool records the USER as depositor (refund address)");
        assertEq(inAmt, net);
        assertEq(net, 0.999 ether);
        assertEq(IERC20F(WETH).balanceOf(SPOKE) - spoke0, net);
        assertEq(IERC20F(WETH).balanceOf(address(sink)), 0.001 ether);
        assertEq(IERC20F(WETH).balanceOf(address(across)), 0);
        assertEq(IERC20F(WETH).allowance(address(across), SPOKE), 0);
    }

    function test_fork_across_nativeDeposit() public onlyFork {
        vm.recordLogs();
        vm.prank(user);
        uint256 net = across.deposit{value: 1 ether}(_p(1 ether), 10, uint64(block.timestamp + 600));
        (bool found, bytes32 dep, uint256 inAmt) = _depositor(vm.getRecordedLogs());
        assertTrue(found);
        assertEq(dep, bytes32(uint256(uint160(user))));
        assertEq(inAmt, net);
        assertEq(address(sink).balance, 0.001 ether);
        assertEq(address(across).balance, 0);
    }

    function test_fork_withdrawEth_destinationIsUser() public onlyFork {
        vm.etch(address(0x64), address(new ForkArbSys()).code);
        address l1 = makeAddr("l1-recipient");
        vm.prank(user);
        uint256 net = cw.withdrawEth{value: 1 ether}(l1, 10, uint64(block.timestamp + 600));
        ForkArbSys a = ForkArbSys(address(0x64));
        assertEq(a.lastDest(), l1, "the Outbox claim pays this address");
        assertEq(a.lastValue(), net);
        assertEq(a.lastCaller(), address(cw));
    }

    /// Real L2GatewayRouter + WETH gateway: the gateway burns from the wrapper and sends the L1 message whose
    /// finalizeInboundTransfer pays the user on Ethereum.
    function test_fork_withdrawWeth_realGateway_l1MessagePaysUser() public onlyFork {
        vm.etch(address(0x64), address(new ForkArbSys()).code);
        address l1 = makeAddr("l1-recipient");
        assertEq(IL2GatewayRouterOut(L2_ROUTER).calculateL2TokenAddress(L1_WETH), WETH);
        assertEq(IL2GatewayRouterOut(L2_ROUTER).getGateway(L1_WETH), L2_WETH_GATEWAY);
        vm.prank(user);
        uint256 net = cw.withdrawErc20(L1_WETH, 2 ether, l1, 10, uint64(block.timestamp + 600));
        ForkArbSys a = ForkArbSys(address(0x64));
        assertEq(a.lastCaller(), L2_WETH_GATEWAY, "message sent by the WETH gateway");
        assertEq(a.lastDest(), L1_WETH_GATEWAY, "to its L1 counterpart");
        assertEq(a.lastValue(), net, "ETH backing the WETH");
        bytes memory d = a.lastData();
        assertEq(bytes4(d), bytes4(keccak256("finalizeInboundTransfer(address,address,address,uint256,bytes)")));
        bytes memory args = new bytes(d.length - 4);
        for (uint256 i = 0; i < args.length; ++i) args[i] = d[i + 4];
        (address token, address from, address to, uint256 amount,) = abi.decode(args, (address, address, address, uint256, bytes));
        assertEq(token, L1_WETH);
        assertEq(from, address(cw), "L2 sender = wrapper");
        assertEq(to, l1, "L1 recipient = the user: the claim pays the user");
        assertEq(amount, net);
        assertEq(IERC20F(WETH).balanceOf(address(cw)), 0);
        assertEq(IERC20F(WETH).balanceOf(address(sink)), 0.002 ether);
    }

    /// Real ERC-5564 announcer: the event comes from the singleton with caller = router; the scanner's filter
    /// (announcer address + scheme + stealth address topic) matches it.
    function test_fork_stealthSend_realAnnouncer() public onlyFork {
        address stealth = makeAddr("fork-stealth");
        bytes memory eph = abi.encodePacked(bytes1(0x03), keccak256("fork-eph"));
        vm.recordLogs();
        vm.prank(user);
        uint256 d = tr.sendStealth{value: 1 ether}(address(0), 1 ether, stealth, eph, 0x5a, false, 10, uint64(block.timestamp + 600));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter != ANNOUNCER) continue;
            found = true;
            assertEq(logs[i].topics[0], ANNOUNCEMENT);
            assertEq(uint256(logs[i].topics[1]), 1);
            assertEq(logs[i].topics[2], bytes32(uint256(uint160(stealth))));
            assertEq(logs[i].topics[3], bytes32(uint256(uint160(address(tr)))));
            (bytes memory e, bytes memory m) = abi.decode(logs[i].data, (bytes, bytes));
            assertEq(e, eph);
            assertEq(m, hex"5a");
        }
        assertTrue(found, "Announcement emitted by the singleton");
        assertEq(stealth.balance, d);
        assertEq(d, 0.999 ether);
    }
}

/// FORK TEST (Ethereum mainnet) — the Ethereum-side wrapper and fee forwarder against the DEPLOYED Robinhood Chain
/// Inbox and L1GatewayRouter / standard ERC-20 gateway. Local EVM only; synthetic user, nothing broadcast.
///   OMEGA_L1_FORK=1 [OMEGA_L1_FORK_RPC=http://127.0.0.1:8750] forge test --match-contract FeeWrappersForkL1 -vv
contract FeeWrappersForkL1Test is Test {
    address internal constant INBOX = 0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D;
    address internal constant L1_ROUTER = 0x6a2E3a1e16FC29f27Ce61429746D558d656975bB;
    address internal constant STD_GATEWAY = 0x85001CC4867C5e1C22dA4B79BB8852B9e2a06da0;
    address internal constant WETH_GATEWAY = 0xF7e12b9614b509C747ab4423bC4ACF923759Cf1B;
    address internal constant BRIDGE = 0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3;
    address internal constant L1_WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant LINK = 0x514910771AF9Ca656af840dff83E8264EcF986CA;
    bytes32 internal constant INBOX_MSG = keccak256("InboxMessageDelivered(uint256,bytes)");

    bool internal forked;
    address internal user = makeAddr("l1-fee-user");
    address internal l2Sink = makeAddr("l2-fee-sink");
    OmegaFeeConfig internal cfg;
    OmegaL1FeeForwarder internal fwd;
    OmegaL1BridgeFeeWrapper internal w;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_L1_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_L1_FORK_RPC", string("https://ethereum-rpc.publicnode.com")), 1);
        require(block.chainid == 1, "not Ethereum");
        forked = true;
        fwd = new OmegaL1FeeForwarder(IArbInboxRetryable(INBOX), IL1GatewayRouterOut(L1_ROUTER), STD_GATEWAY, L1_WETH, l2Sink);
        (bytes32[] memory p, uint16[] memory b) = _products(true);
        cfg = new OmegaFeeConfig(makeAddr("l1FeeOwner"), address(0), address(fwd), p, b, new address[](0));
        w = new OmegaL1BridgeFeeWrapper(IOmegaFeeConfig(address(cfg)), address(fwd), IArbInboxRetryable(INBOX), IL1GatewayRouterOut(L1_ROUTER), STD_GATEWAY);
        vm.deal(user, 100 ether);
    }

    function _gas() internal view returns (OmegaL1BridgeFeeWrapper.RetryableGas memory g) {
        uint256 bf = block.basefee == 0 ? 30 gwei : block.basefee;
        g.maxSubmissionCost = IArbInboxRetryable(INBOX).calculateRetryableSubmissionFee(0, bf) * 4;
        g.gasLimit = 100_000;
        g.maxFeePerGas = 0.2 gwei;
    }

    /// Kind-9 (submit retryable) message data of the last InboxMessageDelivered from the Inbox.
    function _lastRetryable(Vm.Log[] memory logs) internal pure returns (bytes memory m) {
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == INBOX && logs[i].topics[0] == INBOX_MSG) m = abi.decode(logs[i].data, (bytes));
        }
    }

    function _word(bytes memory m, uint256 i) internal pure returns (uint256 v) {
        assembly {
            v := mload(add(add(m, 32), mul(i, 32)))
        }
    }

    function test_fork_l1_depositEth_retryableNamesUser() public onlyFork {
        address l2 = makeAddr("l2-recipient");
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        // Fresh test-deployed addresses can already hold dust on the real chain (well-known deployer nonces): use deltas.
        uint256 f0 = address(fwd).balance;
        vm.recordLogs();
        vm.prank(user);
        w.depositEth{value: 1 ether + gv}(l2, 1 ether, g, 10, uint64(block.timestamp + 600));
        bytes memory m = _lastRetryable(vm.getRecordedLogs());
        // Nitro layout: to, l2CallValue, deposit, maxSubmissionCost, excessFeeRefund, callValueRefund, gasLimit, maxFeePerGas, dataLength
        assertGt(m.length, 0, "real Inbox delivered a retryable message");
        assertEq(address(uint160(_word(m, 0))), l2, "to = user's L2 address");
        assertEq(_word(m, 1), 0.999 ether, "l2CallValue = net");
        assertEq(_word(m, 2), 0.999 ether + gv, "deposit = exactly what the ticket needs");
        assertEq(_word(m, 3), g.maxSubmissionCost);
        assertEq(address(uint160(_word(m, 4))), l2, "excess fee refund = user (not aliased)");
        assertEq(address(uint160(_word(m, 5))), l2, "expiry refund = user (not aliased)");
        assertEq(_word(m, 6), g.gasLimit);
        assertEq(_word(m, 7), g.maxFeePerGas);
        assertEq(_word(m, 8), 0, "no calldata");
        assertEq(address(fwd).balance - f0, 0.001 ether);
    }

    function test_fork_l1_depositErc20_standardGateway() public onlyFork {
        address l2 = makeAddr("l2-recipient");
        assertEq(IL1GatewayRouterOut(L1_ROUTER).getGateway(LINK), STD_GATEWAY);
        deal(LINK, user, 1_000 ether);
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        uint256 esc0 = IERC20F(LINK).balanceOf(STD_GATEWAY);
        vm.startPrank(user);
        IERC20F(LINK).approve(address(w), 100 ether);
        vm.recordLogs();
        uint256 net = w.depositErc20{value: gv}(LINK, 100 ether, l2, g, 10, uint64(block.timestamp + 600));
        vm.stopPrank();
        assertEq(IERC20F(LINK).balanceOf(STD_GATEWAY) - esc0, net, "escrowed in the standard gateway");
        assertEq(IERC20F(LINK).balanceOf(address(fwd)), 0.1 ether);
        assertEq(IERC20F(LINK).balanceOf(address(w)), 0);
        assertEq(IERC20F(LINK).allowance(address(w), STD_GATEWAY), 0);
        bytes memory m = _lastRetryable(vm.getRecordedLogs());
        assertEq(address(uint160(_word(m, 4))), l2, "excess fee refund = user");
        // calldata = finalizeInboundTransfer(token, from, to, amount, data) to the L2 gateway, at word 9
        uint256 off = 9 * 32;
        bytes4 sel;
        assembly {
            sel := mload(add(add(m, 32), off))
        }
        assertEq(sel, bytes4(keccak256("finalizeInboundTransfer(address,address,address,uint256,bytes)")));
        uint256 to;
        uint256 amt;
        assembly {
            to := mload(add(add(m, 32), add(off, 68)))
            amt := mload(add(add(m, 32), add(off, 100)))
        }
        assertEq(address(uint160(to)), l2, "L2 mint goes to the user");
        assertEq(amt, net);
    }

    function test_fork_l1_wethGatewayRefused() public onlyFork {
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaL1BridgeFeeWrapper.GatewayNotSupported.selector, L1_WETH, WETH_GATEWAY));
        w.depositErc20{value: gv}(L1_WETH, 1 ether, user, g, 10, uint64(block.timestamp + 600));
    }

    function test_fork_l1_forwarderFlushesToL2Sink() public onlyFork {
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.prank(user);
        w.depositEth{value: 10 ether + gv}(user, 10 ether, g, 10, uint64(block.timestamp + 600));
        vm.deal(address(this), 1 ether);
        uint256 bal = address(fwd).balance; // the fee plus any dust already at this address on the real chain
        assertGe(bal, 0.01 ether);
        vm.recordLogs();
        fwd.flushEth{value: gv}(g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas);
        bytes memory m = _lastRetryable(vm.getRecordedLogs());
        assertEq(address(uint160(_word(m, 0))), l2Sink);
        assertEq(_word(m, 1), bal, "whole balance bridged to the L2 sink");
        assertEq(address(uint160(_word(m, 4))), l2Sink);
        assertEq(address(uint160(_word(m, 5))), l2Sink);
        assertEq(address(fwd).balance, 0);
    }
}
