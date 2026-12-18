// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaXChainEndpoint} from "../../src/xchain/OmegaXChainEndpoint.sol";
import {OmegaXChainEndpointL1} from "../../src/xchain/OmegaXChainEndpointL1.sol";
import {OmegaXChainEndpointL2} from "../../src/xchain/OmegaXChainEndpointL2.sol";
import {IArbInboxMessenger} from "../../src/xchain/interfaces/IArbitrumMessaging.sol";
import {XChain} from "../../src/xchain/XChain.sol";

/// TEST ONLY stand-ins for the canonical Arbitrum messaging contracts. They queue messages exactly as the real ones
/// would deliver them, so a test (or the invariant handler) decides when — and in which order — each arrives.

/// ArbSys(0x64): sendTxToL1 queues an L2→L1 message (sender = the calling contract).
contract MockArbSysMessenger {
    struct Msg {
        address from;
        address to;
        bytes data;
    }

    Msg[] internal q;

    function sendTxToL1(address destination, bytes calldata data) external payable returns (uint256) {
        q.push(Msg(msg.sender, destination, data));
        return q.length - 1;
    }

    function count() external view returns (uint256) {
        return q.length;
    }

    function get(uint256 i) external view returns (Msg memory) {
        return q[i];
    }

    function arbChainID() external view returns (uint256) {
        return block.chainid;
    }
}

/// Outbox: reports the L2 sender of the message being executed.
contract MockOutboxMessenger {
    address public l2ToL1Sender;

    function set(address s) external {
        l2ToL1Sender = s;
    }
}

/// Bridge: executes an L2→L1 message (msg.sender of the target == this bridge) with the outbox context set.
contract MockBridgeMessenger {
    MockOutboxMessenger public immutable outbox;

    constructor() {
        outbox = new MockOutboxMessenger();
    }

    function activeOutbox() external view returns (address) {
        return address(outbox);
    }

    function executeCall(address l2Sender, address to, bytes calldata data) external returns (bool ok, bytes memory ret) {
        outbox.set(l2Sender);
        (ok, ret) = to.call(data);
        outbox.set(address(0));
    }
}

/// Delayed Inbox: createRetryableTicket queues an L1→L2 message from msg.sender (aliased on delivery).
contract MockInboxMessenger {
    struct Ticket {
        address from;
        address to;
        uint256 l2CallValue;
        uint256 maxSubmissionCost;
        address excessFeeRefundAddress;
        address callValueRefundAddress;
        uint256 gasLimit;
        uint256 maxFeePerGas;
        bytes data;
        uint256 value;
    }

    MockBridgeMessenger public immutable bridgeC;
    Ticket[] internal q;

    constructor() {
        bridgeC = new MockBridgeMessenger();
    }

    function bridge() external view returns (address) {
        return address(bridgeC);
    }

    function createRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256 maxSubmissionCost,
        address excessFeeRefundAddress,
        address callValueRefundAddress,
        uint256 gasLimit,
        uint256 maxFeePerGas,
        bytes calldata data
    ) external payable returns (uint256) {
        require(msg.value >= maxSubmissionCost + l2CallValue + gasLimit * maxFeePerGas, "insufficient value");
        q.push(
            Ticket(
                msg.sender, to, l2CallValue, maxSubmissionCost, excessFeeRefundAddress, callValueRefundAddress, gasLimit, maxFeePerGas, data, msg.value
            )
        );
        return q.length - 1;
    }

    function count() external view returns (uint256) {
        return q.length;
    }

    function get(uint256 i) external view returns (Ticket memory) {
        return q[i];
    }
}

/// Fee sink stand-in: accepts fees exactly like OmegaFeeSink.receivePoolFees (records only).
contract MockXFeeSink {
    mapping(address => uint256) public received;

    receive() external payable {}

    function receivePoolFees(address asset, uint256 amount) external payable {
        require(asset == address(0) ? msg.value == amount : msg.value == 0, "native mismatch");
        received[asset] += amount;
    }
}

/// A recipient that refuses ETH (tests the claimable-credit fallback).
contract RejectEth {
    receive() external payable {
        revert("no eth");
    }

    function claimFrom(OmegaXChainEndpoint e, address asset, address to) external {
        e.claim(asset, to);
    }
}

/// Two chains in one EVM: the L2 endpoint "lives" on 4663, the L1 endpoint on 1. Calls switch block.chainid.
abstract contract XChainFixture is Test {
    uint256 internal constant L2_CHAIN = 4663;
    uint256 internal constant L1_CHAIN = 1;
    uint64 internal constant GRACE = 10 days;
    uint64 internal constant DELAY = 2 days;
    uint160 internal constant ALIAS = uint160(0x1111000000000000000000000000000000001111);
    bytes32 internal constant PRODUCT = keccak256("BRIDGE_XCHAIN");

    address internal owner = makeAddr("xc-owner");
    address internal guardian = makeAddr("xc-guardian");
    address internal user = makeAddr("xc-user");
    address internal recipient = makeAddr("xc-recipient");
    address internal relayer = makeAddr("xc-relayer");
    address internal repay = makeAddr("xc-relayer-repay");

    MockArbSysMessenger internal arbsys;
    MockInboxMessenger internal inbox;
    MockBridgeMessenger internal bridge;
    OmegaFeeConfig internal feeL2;
    OmegaFeeConfig internal feeL1;
    MockXFeeSink internal sinkL2;
    MockXFeeSink internal sinkL1;
    OmegaXChainEndpointL2 internal l2;
    OmegaXChainEndpointL1 internal l1;
    MockERC20 internal tokL2; // e.g. USDG on 4663
    MockERC20 internal tokL1; // e.g. USDC on Ethereum

    uint256 internal deliveredL1; // ArbSys queue position delivered to L1
    uint256 internal deliveredL2; // Inbox queue position delivered to L2

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        MockArbSysMessenger impl = new MockArbSysMessenger();
        vm.etch(address(0x64), address(impl).code);
        arbsys = MockArbSysMessenger(address(0x64));
        inbox = new MockInboxMessenger();
        bridge = inbox.bridgeC();
        feeL2 = _feeConfig(10);
        feeL1 = _feeConfig(10);
        sinkL2 = new MockXFeeSink();
        sinkL1 = new MockXFeeSink();
        tokL2 = new MockERC20("USD (test L2)", "tUSD2", 6);
        tokL1 = new MockERC20("USD (test L1)", "tUSD1", 6);

        address predictedL1 = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        l2 = new OmegaXChainEndpointL2(_cfg(feeL2, address(sinkL2), L1_CHAIN, predictedL1), _limits(address(tokL2)));
        l1 = new OmegaXChainEndpointL1(_cfg(feeL1, address(sinkL1), L2_CHAIN, address(l2)), _limits(address(tokL1)), IArbInboxMessenger(address(inbox)));
        assertEq(address(l1), predictedL1, "predicted L1 endpoint");
        assertEq(l2.peer(), address(l1));
        assertEq(l1.peer(), address(l2));

        vm.deal(user, 1_000 ether);
        vm.deal(relayer, 1_000 ether);
        tokL2.mint(user, 1e15);
        tokL1.mint(user, 1e15);
        tokL2.mint(relayer, 1e15);
        tokL1.mint(relayer, 1e15);
        vm.prank(relayer);
        tokL1.approve(address(l1), type(uint256).max);
        vm.prank(relayer);
        tokL2.approve(address(l2), type(uint256).max);
    }

    function _feeConfig(uint16 bps) internal returns (OmegaFeeConfig) {
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory b = new uint16[](1);
        (p[0], b[0]) = (PRODUCT, bps);
        return new OmegaFeeConfig(owner, guardian, address(0), p, b, new address[](0));
    }

    function _cfg(OmegaFeeConfig fc, address sink, uint256 peerChain, address peer_)
        internal
        view
        returns (OmegaXChainEndpoint.EndpointConfig memory)
    {
        return OmegaXChainEndpoint.EndpointConfig({
            owner: owner,
            guardian: guardian,
            feeConfig: IOmegaFeeConfig(address(fc)),
            feeSink: sink,
            peerChainId: peerChain,
            initialPeer: peer_,
            refundGrace: GRACE,
            configDelay: DELAY
        });
    }

    function _limits(address token) internal pure returns (OmegaXChainEndpoint.AssetLimit[] memory a) {
        a = new OmegaXChainEndpoint.AssetLimit[](2);
        a[0] = OmegaXChainEndpoint.AssetLimit(address(0), 100 ether, 1_000 ether);
        a[1] = OmegaXChainEndpoint.AssetLimit(token, 1e12, 1e13);
    }

    // ------------------------------------------------------------------ chain switching

    function _onL2() internal {
        vm.chainId(L2_CHAIN);
    }

    function _onL1() internal {
        vm.chainId(L1_CHAIN);
    }

    // ------------------------------------------------------------------ intents

    function _params(address inAsset, uint256 amount, address outAsset, uint256 outAmount)
        internal
        view
        returns (OmegaXChainEndpoint.OpenParams memory)
    {
        return OmegaXChainEndpoint.OpenParams({
            inputAsset: inAsset,
            amount: amount,
            outputAsset: outAsset,
            outputAmount: outAmount,
            recipient: recipient,
            fillDeadline: uint64(block.timestamp + 1 hours),
            maxFeeBps: 10,
            deadline: uint64(block.timestamp + 20 minutes)
        });
    }

    /// Open on `src` as `who`; returns the id and the intent exactly as emitted.
    function _open(OmegaXChainEndpoint src, address who, OmegaXChainEndpoint.OpenParams memory p)
        internal
        returns (bytes32 id, XChain.Intent memory it)
    {
        src == OmegaXChainEndpoint(address(l2)) ? _onL2() : _onL1();
        if (p.inputAsset != address(0)) {
            vm.prank(who);
            MockERC20(p.inputAsset).approve(address(src), p.amount);
        }
        vm.recordLogs();
        vm.prank(who);
        id = src.open{value: p.inputAsset == address(0) ? p.amount : 0}(p);
        it = _intentFromLogs(id);
    }

    function _intentFromLogs(bytes32 id) internal returns (XChain.Intent memory it) {
        bytes32 sig = keccak256(
            "IntentOpened(bytes32,address,uint256,(uint256,address,uint256,address,uint256,address,address,uint256,uint256,address,uint256,address,uint64))"
        );
        VmLog[] memory logs = _logs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics.length > 1 && logs[i].topics[0] == sig && logs[i].topics[1] == id) {
                return abi.decode(logs[i].data, (XChain.Intent));
            }
        }
        revert("IntentOpened not found");
    }

    struct VmLog {
        bytes32[] topics;
        bytes data;
    }

    function _logs() internal view returns (VmLog[] memory out) {
        Vm.Log[] memory l = vm.getRecordedLogs();
        out = new VmLog[](l.length);
        for (uint256 i = 0; i < l.length; ++i) out[i] = VmLog(l[i].topics, l[i].data);
    }

    // ------------------------------------------------------------------ transport

    function _gasL1() internal pure returns (bytes memory) {
        return abi.encode(uint256(0.001 ether), uint256(200_000), uint256(0.1 gwei));
    }

    function _valueL1() internal pure returns (uint256) {
        return 0.001 ether + 200_000 * 0.1 gwei;
    }

    /// Fill `it` on its destination endpoint as the relayer.
    function _fill(XChain.Intent memory it) internal returns (bytes32) {
        if (it.dstEndpoint == address(l1)) {
            _onL1();
            uint256 v = (it.outputAsset == address(0) ? it.outputAmount : 0) + _valueL1();
            vm.prank(relayer);
            return l1.fill{value: v}(it, repay, _gasL1());
        }
        _onL2();
        vm.prank(relayer);
        return l2.fill{value: it.outputAsset == address(0) ? it.outputAmount : 0}(it, repay, "");
    }

    function _cancel(XChain.Intent memory it) internal returns (bytes32) {
        if (it.dstEndpoint == address(l1)) {
            _onL1();
            return l1.cancelExpired{value: _valueL1()}(it, _gasL1());
        }
        _onL2();
        return l2.cancelExpired(it, "");
    }

    /// Deliver the next L1→L2 retryable (from the aliased sender). Returns false when none is pending.
    function _deliverToL2() internal returns (bool) {
        if (deliveredL2 >= inbox.count()) return false;
        MockInboxMessenger.Ticket memory t = inbox.get(deliveredL2++);
        _onL2();
        vm.prank(address(uint160(t.from) + ALIAS));
        (bool ok,) = t.to.call(t.data);
        require(ok, "L2 delivery reverted");
        return true;
    }

    /// Deliver the next L2→L1 message through the bridge / outbox.
    function _deliverToL1() internal returns (bool) {
        if (deliveredL1 >= arbsys.count()) return false;
        MockArbSysMessenger.Msg memory m = arbsys.get(deliveredL1++);
        _onL1();
        (bool ok,) = bridge.executeCall(m.from, m.to, m.data);
        require(ok, "L1 delivery reverted");
        return true;
    }

    function _status(OmegaXChainEndpoint e, bytes32 id) internal view returns (OmegaXChainEndpoint.EscrowStatus s) {
        (s,,,,,) = e.escrows(id);
    }

    function _fillStatus(OmegaXChainEndpoint e, bytes32 id) internal view returns (OmegaXChainEndpoint.FillStatus s) {
        (s,,,) = e.fills(id);
    }
}
