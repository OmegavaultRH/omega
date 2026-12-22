// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {IArbInboxRetryable, IL1GatewayRouterOut} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {OmegaXChainEndpoint} from "../../src/xchain/OmegaXChainEndpoint.sol";
import {OmegaXChainEndpointL1} from "../../src/xchain/OmegaXChainEndpointL1.sol";
import {OmegaXChainEndpointL2} from "../../src/xchain/OmegaXChainEndpointL2.sol";
import {IArbInboxMessenger, IArbBridgeMessenger} from "../../src/xchain/interfaces/IArbitrumMessaging.sol";
import {XChain} from "../../src/xchain/XChain.sol";
import {MockArbSysMessenger} from "../xchain/XChainFixture.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IWethF {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function deposit() external payable;
}

function _cfg(address owner, IOmegaFeeConfig fc, address sink, uint256 peerChain, address peer)
    pure
    returns (OmegaXChainEndpoint.EndpointConfig memory)
{
    return OmegaXChainEndpoint.EndpointConfig({
        owner: owner,
        guardian: address(0),
        feeConfig: fc,
        feeSink: sink,
        peerChainId: peerChain,
        initialPeer: peer,
        refundGrace: 10 days,
        configDelay: 2 days
    });
}

/// FORK TEST (Robinhood Chain 4663) — the child-chain endpoint against the real WETH and a FRESH copy of the core fee
/// contracts, with BRIDGE_XCHAIN added through OmegaFeeConfig's ordinary admin path (queued new product), as the
/// add-on deploy does on the live table. Anvil has no ArbOS precompiles: ArbSys(0x64) gets a stand-in that records
/// sendTxToL1 (the live precompile is checked read-only by plan.mjs). Local EVM only; synthetic accounts.
///   OMEGA_FORK=1 [OMEGA_FORK_RPC=…] forge test --match-contract XChainForkL2 -vv
contract XChainForkL2Test is Test {
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    uint160 internal constant ALIAS = uint160(0x1111000000000000000000000000000000001111);
    bytes32 internal constant PRODUCT = keccak256("BRIDGE_XCHAIN");

    bool internal forked;
    address internal feeOwner = makeAddr("feeOwner");
    address internal owner = makeAddr("xc-owner");
    address internal user = makeAddr("xc-user");
    address internal relayer = makeAddr("xc-relayer");
    address internal l1Peer = makeAddr("l1-endpoint"); // synthetic Ethereum endpoint
    OmegaFeeConfig internal cfg;
    OmegaFeeSink internal sink;
    FeeCollector internal col;
    OmegaXChainEndpointL2 internal e;
    MockArbSysMessenger internal arbsys;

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
        col = new FeeCollector(address(this), reg);
        sink = new OmegaFeeSink(col, keccak256("omega.product.bridge.fast.v1"));
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory b = new uint16[](1);
        (p[0], b[0]) = (keccak256("BRIDGE_OFFICIAL"), 10);
        cfg = new OmegaFeeConfig(feeOwner, address(0), address(sink), p, b, new address[](0));
        // Add-on path: the existing table learns BRIDGE_XCHAIN through setFee (queued: a new product) + applyFee.
        vm.prank(feeOwner);
        cfg.setFee(PRODUCT, 10);
        assertEq(cfg.feeBps(PRODUCT), 0, "no fee until the queued product is applied");
        vm.warp(block.timestamp + cfg.timelock());
        cfg.applyFee(PRODUCT);
        assertEq(cfg.feeBps(PRODUCT), 10);

        OmegaXChainEndpoint.AssetLimit[] memory l = new OmegaXChainEndpoint.AssetLimit[](2);
        l[0] = OmegaXChainEndpoint.AssetLimit(address(0), 1 ether, 10 ether);
        l[1] = OmegaXChainEndpoint.AssetLimit(WETH, 1 ether, 10 ether);
        e = new OmegaXChainEndpointL2(_cfg(owner, IOmegaFeeConfig(address(cfg)), address(sink), 1, l1Peer), l);
        MockArbSysMessenger impl = new MockArbSysMessenger();
        vm.etch(address(0x64), address(impl).code);
        arbsys = MockArbSysMessenger(address(0x64));
        vm.deal(user, 10 ether);
        vm.deal(relayer, 10 ether);
        vm.prank(user);
        IWethF(WETH).deposit{value: 2 ether}();
        vm.prank(relayer);
        IWethF(WETH).deposit{value: 2 ether}();
    }

    function _p(address asset, uint256 amt) internal view returns (OmegaXChainEndpoint.OpenParams memory) {
        return OmegaXChainEndpoint.OpenParams({
            inputAsset: asset,
            amount: amt,
            outputAsset: address(0),
            outputAmount: amt * 99 / 100,
            recipient: user,
            fillDeadline: uint64(block.timestamp + 1 hours),
            maxFeeBps: 10,
            deadline: uint64(block.timestamp + 600)
        });
    }

    /// Real WETH escrowed; a CANCELLED retryable from the (synthetic) Ethereum endpoint refunds in full.
    function test_fork_l2_openRealWeth_refundByVerifiedCancel() public onlyFork {
        vm.startPrank(user);
        IWethF(WETH).approve(address(e), 1 ether);
        bytes32 id = e.open(_p(WETH, 1 ether));
        vm.stopPrank();
        assertEq(IWethF(WETH).balanceOf(address(e)), 1 ether);
        uint256 b = IWethF(WETH).balanceOf(user);
        // A message from the UNALIASED peer address is refused; from the alias it is accepted.
        bytes memory payload = abi.encode(uint8(2), id, address(0));
        vm.prank(l1Peer);
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        e.receiveMessage(1, payload);
        vm.prank(address(uint160(l1Peer) + ALIAS));
        e.receiveMessage(1, payload);
        assertEq(IWethF(WETH).balanceOf(user) - b, 1 ether);
    }

    /// Filling an Ethereum→4663 intent on 4663 pays the recipient and queues the FILLED L2→L1 message to the peer.
    function test_fork_l2_fillNative_sendsL2ToL1Message() public onlyFork {
        XChain.Intent memory it = XChain.Intent({
            srcChainId: 1,
            srcEndpoint: l1Peer,
            dstChainId: 4663,
            dstEndpoint: address(e),
            nonce: 1,
            depositor: user,
            inputAsset: address(0),
            inputAmount: 0.999 ether,
            feeAmount: 0.001 ether,
            outputAsset: WETH,
            outputAmount: 0.99 ether,
            recipient: makeAddr("xc-recipient"),
            fillDeadline: uint64(block.timestamp + 1 hours)
        });
        vm.startPrank(relayer);
        IWethF(WETH).approve(address(e), 0.99 ether);
        bytes32 id = e.fill(it, relayer, "");
        vm.stopPrank();
        assertEq(IWethF(WETH).balanceOf(it.recipient), 0.99 ether);
        MockArbSysMessenger.Msg memory m = arbsys.get(arbsys.count() - 1);
        assertEq(m.to, l1Peer);
        assertEq(m.from, address(e));
        (uint256 nonce, bytes memory payload) = abi.decode(_args(m.data), (uint256, bytes));
        assertEq(nonce, 1);
        (uint8 kind, bytes32 mid, address repayTo) = abi.decode(payload, (uint8, bytes32, address));
        assertEq(kind, 1);
        assertEq(mid, id);
        assertEq(repayTo, relayer);
    }

    /// Release pays the fee into the real FeeCollector path: endpoint → OmegaFeeSink.
    function test_fork_l2_feeFlushReachesSink() public onlyFork {
        vm.prank(user);
        bytes32 id = e.open{value: 1 ether}(_p(address(0), 1 ether));
        vm.prank(address(uint160(l1Peer) + ALIAS));
        e.receiveMessage(1, abi.encode(uint8(1), id, relayer));
        uint256 s0 = address(sink).balance;
        e.flushFees(address(0));
        assertEq(address(sink).balance - s0, 0.001 ether);
    }

    function _args(bytes memory callData) internal pure returns (bytes memory a) {
        a = new bytes(callData.length - 4);
        for (uint256 i = 0; i < a.length; ++i) a[i] = callData[i + 4];
    }
}

/// FORK TEST (Ethereum mainnet) — the parent-chain endpoint against the DEPLOYED Robinhood Chain Inbox, Bridge and
/// Outbox. Local EVM only; synthetic accounts, nothing broadcast.
///   OMEGA_L1_FORK=1 [OMEGA_L1_FORK_RPC=…] forge test --match-contract XChainForkL1 -vv
contract XChainForkL1Test is Test {
    address internal constant INBOX = 0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D;
    address internal constant BRIDGE = 0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3;
    address internal constant OUTBOX = 0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9;
    address internal constant L1_ROUTER = 0x6a2E3a1e16FC29f27Ce61429746D558d656975bB;
    address internal constant STD_GATEWAY = 0x85001CC4867C5e1C22dA4B79BB8852B9e2a06da0;
    address internal constant L1_WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    bytes32 internal constant INBOX_MSG = keccak256("InboxMessageDelivered(uint256,bytes)");
    bytes32 internal constant PRODUCT = keccak256("BRIDGE_XCHAIN");
    uint160 internal constant ALIAS = uint160(0x1111000000000000000000000000000000001111);

    bool internal forked;
    address internal owner = makeAddr("xc-owner");
    address internal user = makeAddr("xc-user");
    address internal relayer = makeAddr("xc-relayer");
    address internal l2Peer = makeAddr("l2-endpoint"); // synthetic 4663 endpoint
    OmegaXChainEndpointL1 internal e;
    OmegaL1FeeForwarder internal fwd;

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
        fwd = new OmegaL1FeeForwarder(IArbInboxRetryable(INBOX), IL1GatewayRouterOut(L1_ROUTER), STD_GATEWAY, L1_WETH, makeAddr("l2-fee-sink"));
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory b = new uint16[](1);
        (p[0], b[0]) = (PRODUCT, 10);
        OmegaFeeConfig cfg = new OmegaFeeConfig(makeAddr("l1FeeOwner"), address(0), address(fwd), p, b, new address[](0));
        OmegaXChainEndpoint.AssetLimit[] memory l = new OmegaXChainEndpoint.AssetLimit[](1);
        l[0] = OmegaXChainEndpoint.AssetLimit(address(0), 1 ether, 10 ether);
        e = new OmegaXChainEndpointL1(_cfg(owner, IOmegaFeeConfig(address(cfg)), address(fwd), 4663, l2Peer), l, IArbInboxMessenger(INBOX));
        vm.deal(user, 10 ether);
        vm.deal(relayer, 10 ether);
    }

    function test_fork_l1_realInboxBridgeWiring() public onlyFork {
        assertEq(IArbInboxMessenger(INBOX).bridge(), BRIDGE, "Inbox.bridge() is the verified Bridge");
        assertGt(BRIDGE.code.length, 0);
        assertGt(OUTBOX.code.length, 0);
    }

    function _gas() internal view returns (bytes memory) {
        uint256 bf = block.basefee == 0 ? 30 gwei : block.basefee;
        uint256 sub = IArbInboxRetryable(INBOX).calculateRetryableSubmissionFee(132, bf) * 4;
        return abi.encode(sub, uint256(300_000), uint256(0.2 gwei));
    }

    /// A fill on Ethereum creates a REAL retryable ticket to the 4663 peer, paid by the filler, carrying receiveMessage.
    function test_fork_l1_fill_createsRealRetryableToPeer() public onlyFork {
        XChain.Intent memory it = XChain.Intent({
            srcChainId: 4663,
            srcEndpoint: l2Peer,
            dstChainId: 1,
            dstEndpoint: address(e),
            nonce: 1,
            depositor: user,
            inputAsset: address(0),
            inputAmount: 0.999 ether,
            feeAmount: 0.001 ether,
            outputAsset: address(0),
            outputAmount: 0.99 ether,
            recipient: makeAddr("xc-recipient"),
            fillDeadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory g = _gas();
        uint256 mv = e.messageValue(g);
        uint256 b0 = BRIDGE.balance;
        vm.recordLogs();
        vm.prank(relayer);
        e.fill{value: 0.99 ether + mv}(it, relayer, g);
        assertEq(it.recipient.balance, 0.99 ether);
        assertEq(BRIDGE.balance - b0, mv, "ticket value escrowed in the real Bridge");
        bytes memory m;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == INBOX && logs[i].topics[0] == INBOX_MSG) m = abi.decode(logs[i].data, (bytes));
        }
        assertGt(m.length, 0, "real Inbox delivered a retryable");
        assertEq(address(uint160(_word(m, 0))), l2Peer, "to = the 4663 endpoint");
        assertEq(_word(m, 1), 0, "no call value");
        assertEq(address(uint160(_word(m, 4))), relayer, "excess fee refund = filler (an EOA: not aliased)");
        assertGt(_word(m, 8), 0, "carries receiveMessage calldata");
    }

    /// An executed L2→L1 message: msg.sender = the real Bridge, Outbox reports the peer. Anything else is refused.
    function test_fork_l1_receive_viaRealBridgeAddress() public onlyFork {
        vm.prank(user);
        bytes32 id = e.open{value: 1 ether}(
            OmegaXChainEndpoint.OpenParams({
                inputAsset: address(0),
                amount: 1 ether,
                outputAsset: address(0),
                outputAmount: 0.99 ether,
                recipient: user,
                fillDeadline: uint64(block.timestamp + 1 hours),
                maxFeeBps: 10,
                deadline: uint64(block.timestamp + 600)
            })
        );
        bytes memory payload = abi.encode(uint8(1), id, relayer);
        // Outside an Outbox execution the real Bridge has no active sender: refused.
        vm.prank(BRIDGE);
        vm.expectRevert();
        e.receiveMessage(1, payload);
        // Simulate the Outbox context (the only part that cannot run on a fork without a confirmed assertion).
        vm.mockCall(BRIDGE, abi.encodeWithSelector(IArbBridgeMessenger.activeOutbox.selector), abi.encode(OUTBOX));
        vm.mockCall(OUTBOX, abi.encodeWithSignature("l2ToL1Sender()"), abi.encode(makeAddr("attacker")));
        vm.prank(BRIDGE);
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        e.receiveMessage(1, payload);
        vm.mockCall(OUTBOX, abi.encodeWithSignature("l2ToL1Sender()"), abi.encode(l2Peer));
        vm.prank(relayer);
        vm.expectRevert(OmegaXChainEndpoint.NotFromPeer.selector);
        e.receiveMessage(1, payload);
        uint256 r0 = relayer.balance;
        vm.prank(BRIDGE);
        e.receiveMessage(1, payload);
        assertEq(relayer.balance - r0, 0.999 ether);
        uint256 f0 = address(fwd).balance;
        e.flushFees(address(0));
        assertEq(address(fwd).balance - f0, 0.001 ether, "fee to the Ethereum fee forwarder");
    }

    function _word(bytes memory m, uint256 i) internal pure returns (uint256 v) {
        assembly {
            v := mload(add(add(m, 32), mul(i, 32)))
        }
    }
}
