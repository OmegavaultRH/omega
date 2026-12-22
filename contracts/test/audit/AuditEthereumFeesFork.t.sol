// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {
    IArbInboxRetryable, IL1GatewayRouterOut, IAcrossSpokePoolV3
} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20A {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function deposit() external payable;
}

interface IUsdtApprove {
    function approve(address, uint256) external;
}

/// AUDIT (Ethereum mainnet fork, read-only, nothing broadcast): the Ethereum fee phase exactly as
/// DeployOmegaEthereumFees builds it (deploy/ethereum.config.json addresses), against the REAL WETH9, Across
/// Ethereum SpokePool, Robinhood Chain Inbox / L1GatewayRouter / standard gateway.
///   OMEGA_L1_FORK=1 [OMEGA_L1_FORK_RPC=…] forge test --match-contract AuditEthereumFeesFork -vv
contract AuditEthereumFeesForkTest is Test {
    address constant INBOX = 0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D;
    address constant L1_ROUTER = 0x6a2E3a1e16FC29f27Ce61429746D558d656975bB;
    address constant STD_GATEWAY = 0x85001CC4867C5e1C22dA4B79BB8852B9e2a06da0;
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant SPOKE = 0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5;
    address constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
    address constant L2_SINK = 0x187fd516686b65EdE81816F37dbA2091F4df2052; // 4663 bridgeFeeSink
    bytes32 constant INBOX_MSG = keccak256("InboxMessageDelivered(uint256,bytes)");

    bool forked;
    OmegaL1FeeForwarder fwd;
    OmegaFeeConfig cfg;
    OmegaAcrossFeeWrapper across;
    OmegaL1BridgeFeeWrapper l1w;
    address user = makeAddr("audit-user");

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
        fwd = new OmegaL1FeeForwarder(IArbInboxRetryable(INBOX), IL1GatewayRouterOut(L1_ROUTER), STD_GATEWAY, WETH, L2_SINK);
        bytes32[] memory p = new bytes32[](2);
        uint16[] memory b = new uint16[](2);
        (p[0], b[0]) = (keccak256("BRIDGE_OFFICIAL"), 10);
        (p[1], b[1]) = (keccak256("BRIDGE_ACROSS"), 10);
        cfg = new OmegaFeeConfig(makeAddr("owner"), makeAddr("guardian"), address(fwd), p, b, new address[](0));
        across = new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(cfg)), address(fwd), IAcrossSpokePoolV3(SPOKE));
        l1w = new OmegaL1BridgeFeeWrapper(
            IOmegaFeeConfig(address(cfg)), address(fwd), IArbInboxRetryable(INBOX), IL1GatewayRouterOut(L1_ROUTER), STD_GATEWAY
        );
        vm.deal(user, 100 ether);
    }

    function _p(address inTok, address outTok, uint256 inAmt, uint256 outAmt)
        internal
        view
        returns (OmegaAcrossFeeWrapper.AcrossDeposit memory d)
    {
        d.recipient = user;
        d.inputToken = inTok;
        d.outputToken = outTok;
        d.inputAmount = inAmt;
        d.outputAmount = outAmt;
        d.destinationChainId = 4663;
        d.exclusiveRelayer = address(0);
        d.quoteTimestamp = uint32(block.timestamp);
        d.fillDeadline = uint32(block.timestamp + 3600);
        d.exclusivityDeadline = 0;
    }

    /// Real WETH9.withdraw forwards only the 2300 stipend to the forwarder's receive().
    function test_audit_l1_unwrapRealWeth9() public onlyFork {
        vm.startPrank(user);
        IERC20A(WETH).deposit{value: 1 ether}();
        IERC20A(WETH).transfer(address(fwd), 1 ether);
        vm.stopPrank();
        uint256 b0 = address(fwd).balance;
        fwd.unwrapWeth();
        assertEq(address(fwd).balance - b0, 1 ether);
    }

    /// The live Ethereum SpokePool still accepts the address-typed depositV3 the wrapper calls (native and ERC-20).
    function test_audit_l1_across_realSpokePool_nativeAndUsdc() public onlyFork {
        uint256 f0 = address(fwd).balance;
        vm.prank(user);
        uint256 net = across.deposit{value: 1 ether}(_p(WETH, 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73, 1 ether, 0.99 ether), 10, uint64(block.timestamp + 60));
        assertEq(net, 0.999 ether);
        assertEq(address(fwd).balance - f0, 0.001 ether, "ETH fee at forwarder");

        deal(USDC, user, 1_000e6);
        vm.startPrank(user);
        IERC20A(USDC).approve(address(across), 1_000e6);
        across.deposit(_p(USDC, 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168, 1_000e6, 990e6), 10, uint64(block.timestamp + 60));
        vm.stopPrank();
        assertEq(IERC20A(USDC).balanceOf(address(fwd)), 1e6, "USDC fee at forwarder");
    }

    /// USDC/USDT fees (the bulk of Across volume from Ethereum) can be flushed, but they arrive on 4663 as the
    /// standard-gateway bridged tokens (USDC -> 0x80e0…6cA8, USDT -> 0xE246…4380), which the 4663 AssetRegistry
    /// does not list: OmegaFeeSink.flush then reverts UnsupportedAsset and the fees park in the ownerless sink.
    function test_audit_l1_usdcUsdtFees_flushToStandardGateway() public onlyFork {
        deal(USDC, address(fwd), 5e6);
        deal(USDT, address(fwd), 5e6);
        uint256 subm = IArbInboxRetryable(INBOX).calculateRetryableSubmissionFee(1000, block.basefee == 0 ? 30 gwei : block.basefee) * 4;
        uint256 gv = subm + 300_000 * 0.2 gwei;
        vm.deal(address(this), 1 ether);
        assertEq(IL1GatewayRouterOut(L1_ROUTER).getGateway(USDC), STD_GATEWAY, "USDC uses the standard gateway");
        assertEq(IL1GatewayRouterOut(L1_ROUTER).getGateway(USDT), STD_GATEWAY, "USDT uses the standard gateway");
        fwd.flushToken{value: gv}(USDC, subm, 300_000, 0.2 gwei);
        fwd.flushToken{value: gv}(USDT, subm, 300_000, 0.2 gwei);
        assertEq(IERC20A(USDC).balanceOf(address(fwd)), 0);
        assertEq(IERC20A(USDT).balanceOf(address(fwd)), 0);
    }

    /// Anyone can flush the forwarder's ETH with the minimum gas the contract allows (21 000 gas, 2 wei). The ticket
    /// is created (Inbox accepts it) but an L2 call into OmegaFeeSink.receive() (emits an event) cannot fit in
    /// 21 000 gas, so it is never auto-redeemed: someone must redeem on L2 within 7 days, else the value goes to the
    /// beneficiary (the sink) on expiry. Delay-only griefing; no loss.
    function test_audit_l1_flushEth_minGasTicketAccepted() public onlyFork {
        vm.deal(address(fwd), 1 ether);
        uint256 subm = IArbInboxRetryable(INBOX).calculateRetryableSubmissionFee(0, block.basefee == 0 ? 30 gwei : block.basefee);
        address griefer = makeAddr("griefer");
        vm.deal(griefer, 1 ether);
        vm.prank(griefer);
        fwd.flushEth{value: subm + 21_000 * 2}(subm, 21_000, 2);
        assertEq(address(fwd).balance, 0, "whole balance committed to an under-gassed ticket");
    }
}
