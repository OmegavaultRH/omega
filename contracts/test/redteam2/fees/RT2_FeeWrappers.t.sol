// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FeeWrappersFixture} from "../../fees/FeeWrappersFixture.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {OmegaFeeSink} from "../../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeWrapperBase} from "../../../src/fees/OmegaFeeWrapperBase.sol";
import {OmegaAcrossFeeWrapper} from "../../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaL1FeeForwarder} from "../../../src/fees/OmegaL1FeeForwarder.sol";
import {MockSpokePool, MockInbox} from "../../fees/FeeWrapperMocks.sol";

/// A token that inflates the balance it reports for the last transfer recipient (TEST ONLY): models a hostile asset
/// that a sender picks to make an Omega-routed announcement claim an arbitrary delivered amount.
contract InflatingToken is MockERC20 {
    address public boosted;

    constructor() MockERC20("Inflating (test)", "INF", 18) {}

    function balanceOfView(address a) external view returns (uint256) {
        return balanceOf[a];
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        bool ok = super.transfer(to, amount);
        if (to.code.length == 0) balanceOf[to] += 1e30; // lies (minted out of thin air, only for the recipient EOA)
        return ok;
    }
}

/// Red-team round 2 (2026-12-15): fee wrappers, sinks and forwarders.
contract RT2FeeWrappersTest is FeeWrappersFixture {
    address internal attacker = makeAddr("attacker");
    address internal victim = makeAddr("victim");

    event Announcement(
        uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata
    );
    event FeesReceived(address indexed asset, uint256 amount, address indexed from);

    function setUp() public override {
        super.setUp();
        usdc.mint(victim, 1e12);
        l2tok.mint(victim, 1e24);
        vm.startPrank(victim);
        usdc.approve(address(across), type(uint256).max);
        usdc.approve(address(tr), type(uint256).max);
        usdc.approve(address(l1w), type(uint256).max);
        l2tok.approve(address(cw), type(uint256).max);
        vm.stopPrank();
    }

    function _acrossParams(address recipient, address token, uint256 amount)
        internal
        view
        returns (OmegaAcrossFeeWrapper.AcrossDeposit memory p)
    {
        p = OmegaAcrossFeeWrapper.AcrossDeposit({
            recipient: recipient,
            inputToken: token,
            outputToken: token,
            inputAmount: amount,
            outputAmount: amount * 99 / 100,
            destinationChainId: 1,
            exclusiveRelayer: address(0),
            quoteTimestamp: uint32(block.timestamp),
            fillDeadline: uint32(block.timestamp + 1 hours),
            exclusivityDeadline: 0
        });
    }

    function _gas() internal pure returns (OmegaL1BridgeFeeWrapper.RetryableGas memory) {
        return OmegaL1BridgeFeeWrapper.RetryableGas({maxSubmissionCost: 1e12, gasLimit: 100_000, maxFeePerGas: 1 gwei});
    }

    // ------------------------------------------------------------------ allowance theft (refuted)

    /// A victim holds standing max approvals to every wrapper. No wrapper lets a third party move them: every pull is
    /// from msg.sender only, and no wrapper has a `from` / `depositor` / `payer` parameter.
    function test_RT2F_standingApprovalsCannotBeSpentByThirdParty() public {
        uint256 vUsdc = usdc.balanceOf(victim);
        uint256 vL2 = l2tok.balanceOf(victim);
        vm.startPrank(attacker);
        vm.expectRevert();
        across.deposit(_acrossParams(attacker, address(usdc), 1e9), 100, _dl());
        vm.expectRevert();
        tr.send(address(usdc), 1e9, attacker, 100, _dl());
        vm.expectRevert();
        cw.withdrawErc20(l1tok, 1e20, attacker, 100, _dl());
        vm.deal(attacker, 1 ether);
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.expectRevert();
        l1w.depositErc20{value: gv}(address(usdc), 1e9, attacker, g, 100, _dl());
        vm.stopPrank();
        assertEq(usdc.balanceOf(victim), vUsdc);
        assertEq(l2tok.balanceOf(victim), vL2);
    }

    /// Across refunds and speed-ups belong to `depositor`, which is always msg.sender, never the wrapper or a
    /// caller-chosen address, also for native deposits.
    function test_RT2F_acrossDepositorIsAlwaysCaller() public {
        vm.prank(user);
        across.deposit(_acrossParams(attacker, address(usdc), 1e9), 10, _dl());
        assertEq(spoke.lastDep().depositor, user);
        assertEq(spoke.lastDep().caller, address(across));

        OmegaAcrossFeeWrapper.AcrossDeposit memory p = _acrossParams(dest, address(wn), 1 ether);
        vm.prank(user);
        across.deposit{value: 1 ether}(p, 10, _dl());
        assertEq(spoke.lastDep().depositor, user);
        assertEq(spoke.lastDep().value, 1 ether - 1 ether * 10 / 10_000);
        assertEq(address(across).balance, 0);
    }

    // ------------------------------------------------------------------ fee above signed / ceiling (refuted)

    /// The owner raises BRIDGE_ACROSS through the timelock while a user's transaction (signed at the old rate) is in
    /// flight: it reverts instead of charging more. A decrease in the meantime is charged at the LOWER rate.
    function test_RT2F_feeRaisedAfterSigning_reverts_decreaseHonoured() public {
        _raise(P_ACROSS, 60);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, uint16(60), uint16(10)));
        across.deposit(_acrossParams(dest, address(usdc), 1e9), 10, _dl());

        vm.prank(feeOwner);
        cfg.setFee(P_ACROSS, 5);
        uint256 sinkBefore = usdc.balanceOf(address(bridgeSink));
        vm.prank(user);
        across.deposit(_acrossParams(dest, address(usdc), 1e9), 10, _dl());
        assertEq(usdc.balanceOf(address(bridgeSink)) - sinkBefore, 1e9 * 5 / 10_000);
    }

    /// maxFeeBps above the 1 % ceiling is harmless: the rate comes from the config, which cannot exceed 100.
    function test_RT2F_userMaxAboveCeilingStillChargesGovernedRate() public {
        uint256 sinkBefore = usdc.balanceOf(address(paySink));
        vm.prank(user);
        tr.send(address(usdc), 1e9, dest, type(uint16).max, _dl());
        assertEq(usdc.balanceOf(address(paySink)) - sinkBefore, 0, "PUBLIC_SEND starts at 0");
        vm.prank(user);
        tr.sendStealth(address(usdc), 1e9, dest, _epk(), 7, false, type(uint16).max, _dl());
        assertEq(usdc.balanceOf(address(paySink)) - sinkBefore, 1e9 * 10 / 10_000);
    }

    // ------------------------------------------------------------------ native value games (refuted)

    function test_RT2F_excessNativeAlwaysRefused() public {
        OmegaAcrossFeeWrapper.AcrossDeposit memory p = _acrossParams(dest, address(wn), 1 ether);
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, 1 ether, 2 ether));
        across.deposit{value: 2 ether}(p, 10, _dl());
        // ERC-20 deposit with ETH attached: the native branch is chosen and the token must be the wrapped native.
        vm.expectRevert(abi.encodeWithSelector(OmegaAcrossFeeWrapper.WrongInputToken.selector, address(usdc)));
        across.deposit{value: 1e6}(_acrossParams(dest, address(usdc), 1e6), 10, _dl());
        vm.expectRevert(OmegaFeeWrapperBase.UnexpectedNative.selector);
        tr.send{value: 1}(address(usdc), 1e9, dest, 10, _dl());
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, gv, gv + 1));
        l1w.depositErc20{value: gv + 1}(address(usdc), 1e9, dest, g, 10, _dl());
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, 1 ether + gv, 1 ether + gv + 1));
        l1w.depositEth{value: 1 ether + gv + 1}(dest, 1 ether, g, 10, _dl());
        vm.stopPrank();
    }

    /// ETH deposit to L2: every refund of the ticket goes to the user's L2 recipient (not the wrapper or its alias);
    /// the ticket is exactly funded; the wrapper keeps nothing. The fee is charged on `amount`, never on the gas.
    function test_RT2F_l1EthTicketRefundsGoToRecipient() public {
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = _gas();
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        vm.prank(user);
        l1w.depositEth{value: 1 ether + gv}(dest, 1 ether, g, 10, _dl());
        MockInbox.Ticket memory t = inbox.lastTicket();
        assertEq(t.to, dest);
        assertEq(t.excessFeeRefundAddress, dest);
        assertEq(t.callValueRefundAddress, dest);
        assertEq(t.l2CallValue, 1 ether - 1 ether * 10 / 10_000);
        assertEq(t.value, t.l2CallValue + gv);
        assertEq(address(l1w).balance, 0);
        assertEq(address(fwd).balance, 1 ether * 10 / 10_000);
    }

    // ------------------------------------------------------------------ L1 forwarder (refuted)

    /// Anyone can flush, with any gas parameters, but the destination and both refund addresses are always the L2 fee
    /// sink; a custom / WETH gateway token is refused (it could bounce to the forwarder's alias).
    function test_RT2F_forwarderOnlyEverPaysL2Sink() public {
        vm.deal(address(fwd), 5 ether);
        vm.deal(attacker, 1 ether);
        uint256 gv = 1e12 + 100_000 * 2;
        vm.prank(attacker);
        fwd.flushEth{value: gv}(1e12, 100_000, 2);
        MockInbox.Ticket memory t = inbox.lastTicket();
        address l2Sink = fwd.L2_FEE_SINK();
        assertEq(t.to, l2Sink);
        assertEq(t.excessFeeRefundAddress, l2Sink);
        assertEq(t.callValueRefundAddress, l2Sink);
        assertEq(t.l2CallValue, 5 ether);
        assertEq(address(fwd).balance, 0);

        MockERC20 c = new MockERC20("custom (test)", "CUS", 18);
        c.mint(address(fwd), 1e18);
        l1r.setCustom(address(c), true);
        vm.prank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(OmegaL1FeeForwarder.GatewayNotSupported.selector, address(c), address(l1r.custom()))
        );
        fwd.flushToken{value: gv}(address(c), 1e12, 100_000, 2);
    }

    // ------------------------------------------------------------------ RT2-F-01 (Info): dust fee rounds to 0

    /// STEALTH_SEND = 10 bps: any gross below 1,000 base units pays no fee. For a 6-decimal stable that is < 0.001
    /// units per send, far below the gas cost of splitting, so not economically exploitable.
    function test_RT2F01_dustRoundsFeeToZero() public {
        uint256 sinkBefore = usdc.balanceOf(address(paySink));
        vm.prank(user);
        tr.sendStealth(address(usdc), 999, dest, _epk(), 1, true, 10, _dl());
        assertEq(usdc.balanceOf(address(paySink)), sinkBefore);
        assertEq(usdc.balanceOf(dest), 999);
    }

    // ------------------------------------------------------------------ RT2-F-02 (Info): sink event spoofing

    /// receivePoolFees is a record-only hook anyone can call: a stranger can emit FeesReceived for any amount without
    /// sending anything. Money moves only through flush (balance-based) and FeeCollector receipts, so no accounting
    /// can be inflated; dashboards must not sum FeesReceived.
    function test_RT2F02_sinkFeesReceivedIsSpoofableButCountsNothing() public {
        vm.expectEmit(true, true, true, true, address(bridgeSink));
        emit FeesReceived(address(usdc), 1e30, attacker);
        vm.prank(attacker);
        bridgeSink.receivePoolFees(address(usdc), 1e30);
        vm.expectRevert(OmegaFeeSink.NothingToFlush.selector);
        bridgeSink.flush(address(usdc));
        vm.prank(attacker);
        fwd.receivePoolFees(address(usdc), 1e30); // same on Ethereum
        assertEq(usdc.balanceOf(address(fwd)), 0);
    }

    // ------------------------------------------------------------------ RT2-F-03 (Info): announcement amount

    /// With announceAsset = true the metadata amount is what the stealth address's balance rose by, as reported by
    /// the token the SENDER chose. A hostile token makes an Omega-routed Announcement (caller = the router) claim
    /// any amount. The announcement is not an attestation: scanners must value receipts by their own balance reads
    /// of known tokens (packages/chain scanner ignores `caller`, as documented).
    function test_RT2F03_hostileTokenInflatesAnnouncedAmount() public {
        InflatingToken t = new InflatingToken();
        t.mint(attacker, 1000);
        address stealth = makeAddr("stealth");
        vm.startPrank(attacker);
        t.approve(address(tr), type(uint256).max);
        uint256 delivered = tr.sendStealth(address(t), 1000, stealth, _epk(), 9, true, 10, _dl());
        vm.stopPrank();
        assertEq(t.balanceOfView(stealth), 999 + 1e30);
        assertGt(delivered, 1e30, "announced delivered amount is token-reported");
    }

    function _epk() internal pure returns (bytes memory k) {
        k = new bytes(33);
        k[0] = 0x02;
        k[1] = 0x11;
    }
}
