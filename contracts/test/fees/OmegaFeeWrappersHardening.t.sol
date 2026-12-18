// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {FeeWrappersFixture} from "./FeeWrappersFixture.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {OmegaFeeWrapperBase} from "../../src/fees/OmegaFeeWrapperBase.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";
import {
    IAcrossSpokePoolV3,
    IL2GatewayRouterOut,
    IArbInboxRetryable,
    IL1GatewayRouterOut
} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {RogueFeeConfig, MockSpokePool, MockInbox, BurnableMock, MockBurnGateway} from "./FeeWrapperMocks.sol";

/// transferFrom does not consume the allowance (so a wrapper that forgot to reset its approval would leave one).
/// transferFrom reports success but moves nothing.
contract HollowPullERC20_TESTONLY is MockERC20 {
    constructor() MockERC20("hollow pull (test)", "HOLLOW", 18) {}

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return true;
    }
}

/// Plain transfers out of the wrapper burn instead of crediting the recipient.
contract BurnOnTransferERC20_TESTONLY is MockERC20 {
    constructor() MockERC20("burn on transfer (test)", "BURN", 18) {}

    function transfer(address, uint256 amount) public override returns (bool) {
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        return true;
    }
}

contract RejectEthRecipient_TESTONLY {
    receive() external payable {
        revert("no ETH");
    }
}

contract NoDecrementERC20_TESTONLY is MockERC20 {
    constructor() MockERC20("no-decrement (test)", "NDEC", 18) {}

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        _transfer(from, to, amount);
        return true;
    }
}

/// As above, and approve(x, 0) is silently ignored (a token the wrapper cannot clean up after).
contract StickyAllowanceERC20_TESTONLY is NoDecrementERC20_TESTONLY {
    function approve(address spender, uint256 amount) public override returns (bool) {
        if (amount == 0) return true;
        return super.approve(spender, amount);
    }
}

/// Child-chain router whose gateway burns one unit less than asked (a wrapper must not keep the rest).
contract ShortBurnL2Router_TESTONLY {
    BurnableMock public immutable token;
    MockBurnGateway public immutable gateway = new MockBurnGateway();

    constructor(BurnableMock t) {
        token = t;
    }

    function calculateL2TokenAddress(address) external view returns (address) {
        return address(token);
    }

    function getGateway(address) external view returns (address) {
        return address(gateway);
    }

    function outboundTransfer(address, address to, uint256 amount, bytes calldata) external payable returns (bytes memory) {
        gateway.burn(address(token), msg.sender, amount - 1, to);
        return "";
    }
}

/// Spoke pool stub that reports an EOA as wrapped native token.
contract SpokeWithEoaWrappedNative_TESTONLY {
    function wrappedNativeToken() external pure returns (address) {
        return address(0xBEEF);
    }
}

/// Pre-audit hardening: kills the Gambit mutants of the fee wrappers that
/// survived the original suite and covers their untested revert branches.
contract OmegaFeeWrappersHardeningTest is FeeWrappersFixture {
    event FeesReceived(address indexed asset, uint256 amount, address indexed from);

    function _ap(address token, uint256 amount) internal returns (OmegaAcrossFeeWrapper.AcrossDeposit memory) {
        return OmegaAcrossFeeWrapper.AcrossDeposit({
            recipient: dest,
            inputToken: token,
            outputToken: makeAddr("outToken"),
            inputAmount: amount,
            outputAmount: amount * 99 / 100,
            destinationChainId: 1,
            exclusiveRelayer: address(0),
            quoteTimestamp: uint32(block.timestamp),
            fillDeadline: uint32(block.timestamp + 6 hours),
            exclusivityDeadline: 0
        });
    }

    function _gas() internal pure returns (OmegaL1BridgeFeeWrapper.RetryableGas memory) {
        return OmegaL1BridgeFeeWrapper.RetryableGas({maxSubmissionCost: 1e13, gasLimit: 100_000, maxFeePerGas: 1e8});
    }

    function _gv() internal pure returns (uint256) {
        return 1e13 + 100_000 * 1e8;
    }

    // ================================================================== base: fee hand-off, quote clamp, stray ETH

    function test_base_erc20Fee_notifiesSink() public {
        vm.expectEmit(true, true, false, true, address(bridgeSink));
        emit FeesReceived(address(usdc), 1e3, address(across));
        vm.prank(user);
        across.deposit(_ap(address(usdc), 1e6), 10, _dl());
    }

    /// A zero fee moves nothing and calls nobody: no transfer to, and no notification of, the sink.
    function test_base_zeroFee_sinkUntouched() public {
        vm.prank(feeGuardian);
        cfg.zeroAll();
        vm.recordLogs();
        vm.prank(user);
        across.deposit(_ap(address(usdc), 1e6), 10, _dl());
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            assertTrue(logs[i].emitter != address(bridgeSink), "sink must not be called for a zero fee");
            if (logs[i].emitter == address(usdc) && logs[i].topics[0] == keccak256("Transfer(address,address,uint256)")) {
                assertTrue(address(uint160(uint256(logs[i].topics[2]))) != address(bridgeSink), "no zero transfer");
            }
        }
    }

    /// The review-screen quote clamps a rogue rate to the 1 % ceiling (execution reverts instead).
    function test_base_quoteClampsToCeiling() public {
        RogueFeeConfig rc = new RogueFeeConfig();
        rc.set(250);
        OmegaAcrossFeeWrapper w =
            new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(rc)), address(bridgeSink), IAcrossSpokePoolV3(address(spoke)));
        (uint256 fee, uint16 bps, uint256 net) = w.quoteFee(1e6);
        assertEq(bps, 100);
        assertEq(fee, 1e4);
        assertEq(net, 1e6 - 1e4);
    }

    /// ETH forced into a wrapper (selfdestruct / coinbase) is never spent and never blocks a native call.
    function test_base_forcedEth_untouchedByNativeCall() public {
        vm.deal(address(across), 3 ether);
        vm.prank(user);
        uint256 net = across.deposit{value: 1 ether}(_ap(address(wn), 1 ether), 10, _dl());
        assertEq(net, 0.999 ether);
        assertEq(address(across).balance, 3 ether, "forced ETH untouched");
        vm.deal(address(cw), 2 ether);
        vm.prank(user);
        cw.withdrawEth{value: 1 ether}(user, 10, _dl());
        assertEq(address(cw).balance, 2 ether);
    }

    /// A token that ignores approve(x, 0) and does not consume allowances: the wrapper refuses to leave an approval.
    function test_base_stickyAllowance_reverts() public {
        StickyAllowanceERC20_TESTONLY t = new StickyAllowanceERC20_TESTONLY();
        t.mint(user, 1e24);
        vm.startPrank(user);
        t.approve(address(across), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.AllowanceLeft.selector, address(t), address(spoke)));
        across.deposit(_ap(address(t), 1e18), 10, _dl());
        vm.stopPrank();
    }

    // ================================================================== Across

    function test_across_inputValidation() public {
        vm.startPrank(user);
        OmegaAcrossFeeWrapper.AcrossDeposit memory p = _ap(address(usdc), 1e6);
        p.recipient = address(0);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        across.deposit(p, 10, _dl());
        p = _ap(address(usdc), 1e6);
        p.outputToken = address(0);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        across.deposit(p, 10, _dl());
        p = _ap(address(usdc), 1e6);
        p.inputToken = address(0);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        across.deposit(p, 10, _dl());
        p = _ap(address(usdc), 1e6);
        p.outputAmount = 0;
        vm.expectRevert(OmegaAcrossFeeWrapper.ZeroOutput.selector);
        across.deposit(p, 10, _dl());
        p = _ap(address(usdc), 0);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        across.deposit(p, 10, _dl());
        vm.stopPrank();
    }

    function test_across_constructorRejectsEoaWrappedNative() public {
        SpokeWithEoaWrappedNative_TESTONLY s = new SpokeWithEoaWrappedNative_TESTONLY();
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(cfg)), address(bridgeSink), IAcrossSpokePoolV3(address(s)));
    }

    function test_across_resetsApproval_evenIfSpokeLeavesIt() public {
        NoDecrementERC20_TESTONLY t = new NoDecrementERC20_TESTONLY();
        t.mint(user, 1e24);
        vm.startPrank(user);
        t.approve(address(across), type(uint256).max);
        across.deposit(_ap(address(t), 1e18), 10, _dl());
        vm.stopPrank();
        assertEq(t.allowance(address(across), address(spoke)), 0);
    }

    // ================================================================== canonical withdrawals (child chain)

    function test_cw_inputValidation_andQuote() public {
        vm.startPrank(user);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        cw.withdrawEth{value: 1 ether}(address(0), 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        cw.withdrawEth{value: 0}(user, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        cw.withdrawErc20(l1tok, 1e18, address(0), 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        cw.withdrawErc20(address(0), 1e18, user, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        cw.withdrawErc20(l1tok, 0, user, 10, _dl());
        vm.stopPrank();
        (uint256 fee, uint16 bps, uint256 net) = cw.quoteFee(7 ether);
        assertEq(fee, 0.007 ether);
        assertEq(bps, 10);
        assertEq(net, 6.993 ether);
    }

    function test_cw_gatewayBurnsLess_reverts() public {
        ShortBurnL2Router_TESTONLY r = new ShortBurnL2Router_TESTONLY(l2tok);
        OmegaCanonicalWithdrawFeeWrapper w =
            new OmegaCanonicalWithdrawFeeWrapper(IOmegaFeeConfig(address(cfg)), address(bridgeSink), IL2GatewayRouterOut(address(r)));
        vm.startPrank(user);
        l2tok.approve(address(w), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.RetainedFunds.selector, address(l2tok), 0, 1));
        w.withdrawErc20(l1tok, 1e18, user, 10, _dl());
        vm.stopPrank();
    }

    // ================================================================== official bridge (Ethereum side)

    function test_l1w_constructorConfig() public {
        IOmegaFeeConfig c = IOmegaFeeConfig(address(cfg));
        IArbInboxRetryable ib = IArbInboxRetryable(address(inbox));
        address std = address(l1r.standard());
        // ETH-only deployment: no router, no gateway.
        OmegaL1BridgeFeeWrapper ethOnly = new OmegaL1BridgeFeeWrapper(c, address(fwd), ib, IL1GatewayRouterOut(address(0)), address(0));
        vm.expectRevert(OmegaL1BridgeFeeWrapper.Erc20Disabled.selector);
        ethOnly.depositErc20(address(usdc), 1, user, _gas(), 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaL1BridgeFeeWrapper(c, address(fwd), ib, IL1GatewayRouterOut(address(0)), std);
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaL1BridgeFeeWrapper(c, address(fwd), ib, IL1GatewayRouterOut(makeAddr("noCodeRouter")), std);
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaL1BridgeFeeWrapper(c, address(fwd), ib, IL1GatewayRouterOut(address(l1r)), makeAddr("noCodeGateway"));
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaL1BridgeFeeWrapper(c, address(fwd), IArbInboxRetryable(makeAddr("noCodeInbox")), IL1GatewayRouterOut(address(l1r)), std);
    }

    function test_l1w_inputValidation_andQuote() public {
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = _gv();
        vm.startPrank(user);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        l1w.depositEth{value: 1 ether + gv}(address(0), 1 ether, g, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        l1w.depositEth{value: gv}(user, 0, g, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        l1w.depositErc20{value: gv}(address(usdc), 1e6, address(0), g, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        l1w.depositErc20{value: gv}(address(0), 1e6, user, g, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        l1w.depositErc20{value: gv}(address(usdc), 0, user, g, 10, _dl());
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, gv, gv + 1));
        l1w.depositErc20{value: gv + 1}(address(usdc), 1e6, user, g, 10, _dl());
        g.maxSubmissionCost = 0;
        vm.expectRevert(OmegaL1BridgeFeeWrapper.BadRetryableGas.selector);
        l1w.depositErc20{value: gv}(address(usdc), 1e6, user, g, 10, _dl());
        vm.stopPrank();
        (uint256 fee, uint16 bps, uint256 net) = l1w.quoteFee(3 ether);
        assertEq(fee, 0.003 ether);
        assertEq(bps, 10);
        assertEq(net, 2.997 ether);
    }

    function test_l1w_resetsApproval_evenIfGatewayLeavesIt() public {
        NoDecrementERC20_TESTONLY t = new NoDecrementERC20_TESTONLY();
        t.mint(user, 1e24);
        vm.startPrank(user);
        t.approve(address(l1w), type(uint256).max);
        l1w.depositErc20{value: _gv()}(address(t), 1e18, user, _gas(), 10, _dl());
        vm.stopPrank();
        assertEq(t.allowance(address(l1w), address(l1r.standard())), 0);
    }

    // ================================================================== L1 fee forwarder

    function test_fwd_sinkIsTheConfiguredL2Address() public {
        assertEq(fwd.L2_FEE_SINK(), makeAddr("l2FeeSink"));
        vm.deal(address(fwd), 1 ether);
        fwd.flushEth{value: _gv()}(1e13, 100_000, 1e8);
        assertEq(inbox.lastTicket().to, makeAddr("l2FeeSink"));
    }

    function test_fwd_constructorConfig() public {
        IArbInboxRetryable ib = IArbInboxRetryable(address(inbox));
        address s = makeAddr("l2FeeSink");
        address std = address(l1r.standard());
        vm.expectRevert(OmegaL1FeeForwarder.ZeroAddress.selector);
        new OmegaL1FeeForwarder(ib, IL1GatewayRouterOut(address(l1r)), std, address(wn), address(0));
        vm.expectRevert(OmegaL1FeeForwarder.InvalidConfig.selector);
        new OmegaL1FeeForwarder(IArbInboxRetryable(makeAddr("noCode")), IL1GatewayRouterOut(address(l1r)), std, address(wn), s);
        vm.expectRevert(OmegaL1FeeForwarder.InvalidConfig.selector);
        new OmegaL1FeeForwarder(ib, IL1GatewayRouterOut(makeAddr("noCodeRouter")), std, address(wn), s);
        vm.expectRevert(OmegaL1FeeForwarder.InvalidConfig.selector);
        new OmegaL1FeeForwarder(ib, IL1GatewayRouterOut(address(l1r)), makeAddr("noCodeGw"), address(wn), s);
        vm.expectRevert(OmegaL1FeeForwarder.InvalidConfig.selector);
        new OmegaL1FeeForwarder(ib, IL1GatewayRouterOut(address(l1r)), std, makeAddr("noCodeWeth"), s);
        // ETH-only forwarder: no router, no WETH.
        OmegaL1FeeForwarder ethOnly = new OmegaL1FeeForwarder(ib, IL1GatewayRouterOut(address(0)), address(0), address(0), s);
        vm.expectRevert(OmegaL1FeeForwarder.InvalidConfig.selector);
        ethOnly.flushToken(address(usdc), 1e13, 100_000, 1e8);
        vm.expectRevert(OmegaL1FeeForwarder.InvalidConfig.selector);
        ethOnly.unwrapWeth();
    }

    function test_fwd_flushToken_checks() public {
        usdc.mint(address(fwd), 5e6);
        l1r.setCustom(address(usdc), true);
        vm.expectRevert(abi.encodeWithSelector(OmegaL1FeeForwarder.GatewayNotSupported.selector, address(usdc), address(l1r.custom())));
        fwd.flushToken{value: _gv()}(address(usdc), 1e13, 100_000, 1e8);
        l1r.setCustom(address(usdc), false);
        vm.expectRevert(OmegaL1FeeForwarder.NativeMismatch.selector);
        fwd.flushToken{value: _gv() - 1}(address(usdc), 1e13, 100_000, 1e8);
        vm.expectRevert(OmegaL1FeeForwarder.BadRetryableGas.selector);
        fwd.flushToken{value: _gv()}(address(usdc), 1e13, 20_999, 1e8);
        MockERC20 empty = new MockERC20("e", "e", 18);
        vm.expectRevert(OmegaL1FeeForwarder.NothingToFlush.selector);
        fwd.flushToken{value: _gv()}(address(empty), 1e13, 100_000, 1e8);
        vm.expectRevert(OmegaL1FeeForwarder.NothingToFlush.selector);
        fwd.unwrapWeth();
        vm.expectRevert(OmegaL1FeeForwarder.NativeMismatch.selector);
        fwd.flushEth{value: 1}(1e13, 100_000, 1e8);
    }

    function test_fwd_flushToken_resetsApproval() public {
        NoDecrementERC20_TESTONLY t = new NoDecrementERC20_TESTONLY();
        t.mint(address(fwd), 7e18);
        fwd.flushToken{value: _gv()}(address(t), 1e13, 100_000, 1e8);
        assertEq(t.balanceOf(address(fwd)), 0);
        assertEq(t.allowance(address(fwd), address(l1r.standard())), 0);
    }

    function test_fwd_receivePoolFees_nativeChecks() public {
        vm.deal(address(this), 1 ether);
        vm.expectRevert(OmegaL1FeeForwarder.NativeMismatch.selector);
        fwd.receivePoolFees{value: 1}(address(0), 2);
        vm.expectRevert(OmegaL1FeeForwarder.NativeMismatch.selector);
        fwd.receivePoolFees{value: 1}(address(usdc), 0);
        fwd.receivePoolFees{value: 5}(Economics.NATIVE, 5);
        assertEq(address(fwd).balance, 5);
    }

    // ================================================================== transfer router

    function test_tr_deadline_valueAndQuote() public {
        uint64 past = uint64(block.timestamp - 1);
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.Expired.selector, past));
        tr.send(address(usdc), 1e6, dest, 10, past);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, 2 ether, 1 ether));
        tr.send{value: 1 ether}(address(0), 2 ether, dest, 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        tr.send(address(usdc), 0, dest, 10, _dl());
        vm.stopPrank();
        (uint256 fee, uint16 bps, uint256 net) = tr.quoteFee(P_STEALTH, 1e6);
        assertEq(fee, 1e3);
        assertEq(bps, 10);
        assertEq(net, 1e6 - 1e3);
    }

    /// The Economics.NATIVE sentinel is an alias of address(0) for stealth sends too.
    function test_tr_stealth_nativeSentinelAlias() public {
        address stealth = makeAddr("stealth");
        vm.prank(user);
        uint256 delivered = tr.sendStealth{value: 1 ether}(
            Economics.NATIVE, 1 ether, stealth, abi.encodePacked(bytes1(0x03), keccak256("e")), 7, true, 10, _dl()
        );
        assertEq(delivered, 0.999 ether);
        assertEq(stealth.balance, 0.999 ether);
        assertEq(address(paySink).balance, 0.001 ether);
    }
    function test_tr_nativeRecipientRejects_reverts() public {
        RejectEthRecipient_TESTONLY r = new RejectEthRecipient_TESTONLY();
        vm.deal(user, 1 ether);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSignature("NativeTransferFailed(address)", address(r)));
        tr.send{value: 1 ether}(address(0), 1 ether, address(r), 10, _dl());
    }

    function test_tr_hollowPull_zeroAmount() public {
        HollowPullERC20_TESTONLY h = new HollowPullERC20_TESTONLY();
        vm.prank(user);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        tr.send(address(h), 1e18, dest, 10, _dl());
    }

    function test_tr_nothingDelivered_reverts() public {
        BurnOnTransferERC20_TESTONLY b = new BurnOnTransferERC20_TESTONLY();
        b.mint(user, 1e18);
        vm.startPrank(user);
        b.approve(address(tr), type(uint256).max);
        vm.expectRevert(OmegaTransferFeeRouter.NothingDelivered.selector);
        tr.send(address(b), 1e18, dest, 10, _dl());
        vm.stopPrank();
    }

    function test_across_constructorRejectsEoaSpokePool() public {
        address eoa = makeAddr("spoke-eoa");
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaAcrossFeeWrapper(IOmegaFeeConfig(address(cfg)), address(bridgeSink), IAcrossSpokePoolV3(eoa));
    }
}
