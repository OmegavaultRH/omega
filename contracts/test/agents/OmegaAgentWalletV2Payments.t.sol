// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Test.sol";
import {OmegaAgentWalletV2 as W} from "../../src/agents/OmegaAgentWalletV2.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {AgentWalletV2Base} from "./OmegaAgentWalletV2.t.sol";
import {MockEip3009} from "./AgentWalletPaymentMocks.sol";

/// Signed payments (x402 `exact`, EIP-3009) from an agent wallet v2: registration charged against the caps, ERC-1271
/// only for registered digests, and every way to make a signature move more than the caps refused.
contract OmegaAgentWalletV2PaymentsTest is AgentWalletV2Base {
    MockEip3009 internal tok;
    uint256 internal agentKey = uint256(keccak256(abi.encodePacked("agent"))); // makeAddr("agent")'s key
    address internal payee = makeAddr("payee");
    address internal facilitator = makeAddr("facilitator");
    uint256 internal constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    uint256 internal constant N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;

    function setUp() public override {
        super.setUp();
        assertEq(vm.addr(agentKey), agent);
        tok = new MockEip3009("USD Coin", "2");
        tok.mint(address(w), 1_000e6);
        vm.startPrank(owner);
        w.setCap(address(tok), USD_TX, USD_DAY, 1 days);
        w.setRecipient(payee, true);
        vm.stopPrank();
    }

    struct Auth {
        address to;
        uint256 value;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
    }

    function _auth(uint256 value, bytes32 nonce) internal view returns (Auth memory a) {
        a = Auth(payee, value, block.timestamp - 1, block.timestamp + 5 minutes, nonce);
        if (a.validBefore > w.paymentDeadline(address(tok))) a.validBefore = w.paymentDeadline(address(tok));
    }

    function _register(Auth memory a) internal returns (bytes32 d) {
        vm.prank(agent);
        d = w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
    }

    function _sign(uint256 key, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, d);
        return abi.encodePacked(r, s, v);
    }

    function _settle(Auth memory a, bytes memory sig) internal returns (bool ok) {
        vm.prank(facilitator);
        (ok,) = address(tok)
            .call(
                abi.encodeCall(
                    MockEip3009.transferWithAuthorization,
                    (address(w), a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig)
                )
            );
    }

    function _structDigest(Auth memory a) internal view returns (bytes32) {
        bytes32 sh = keccak256(
            abi.encode(
                tok.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(),
                address(w),
                a.to,
                a.value,
                a.validAfter,
                a.validBefore,
                a.nonce
            )
        );
        return keccak256(abi.encodePacked(hex"1901", tok.DOMAIN_SEPARATOR(), sh));
    }

    // ------------------------------------------------------------------------------------------------ happy path
    function test_pay_registerSignSettle() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes32 d = _register(a);
        assertEq(d, _structDigest(a), "digest = the token's EIP-712 TransferWithAuthorization digest");
        assertEq(w.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), tok.TRANSFER_WITH_AUTHORIZATION_TYPEHASH());
        (, uint256 inWindow,) = w.remaining(address(tok));
        assertEq(inWindow, USD_DAY - 10e6, "charged at registration");
        bytes memory sig = _sign(agentKey, d);
        assertEq(w.isValidSignature(d, sig), bytes4(0x1626ba7e));
        assertTrue(_settle(a, sig));
        assertEq(tok.balanceOf(payee), 10e6);
        assertEq(tok.balanceOf(address(w)), 990e6);
        (, inWindow,) = w.remaining(address(tok));
        assertEq(inWindow, USD_DAY - 10e6, "settling charges nothing more");
        // replay: the token's nonce is used
        assertFalse(_settle(a, sig));
        assertEq(tok.balanceOf(payee), 10e6);
    }

    function test_pay_cappedBudgetIsShared() public {
        _register(_auth(100e6, bytes32(uint256(1))));
        _register(_auth(100e6, bytes32(uint256(2))));
        // 200 of 250 used: a transfer of 60 by execute is over the window
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(tok), 60e6, 50e6));
        w.execute(_one(W.Call(address(tok), 0, abi.encodeCall(MockERC20.transfer, (payee, 60e6)))));
        // and a third payment of 60 too
        Auth memory a = _auth(60e6, bytes32(uint256(3)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(tok), 60e6, 50e6));
        w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
        // after the window rolls, budget is back
        vm.warp(block.timestamp + 1 days + 2 hours + 1);
        _register(_auth(60e6, bytes32(uint256(3))));
    }

    // ------------------------------------------------------------------------------------------------ refusals at registration
    function test_pay_overTxCapRefused() public {
        Auth memory a = _auth(USD_TX + 1, bytes32(uint256(1)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(tok), USD_TX + 1, USD_TX));
        w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
    }

    function test_pay_payeeNotAllowlistedRefused() public {
        Auth memory a = _auth(1e6, bytes32(uint256(1)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, attacker));
        w.authorizePayment(address(tok), attacker, a.value, a.validAfter, a.validBefore, a.nonce);
    }

    function test_pay_uncappedTokenRefused() public {
        MockEip3009 other = new MockEip3009("Other", "1");
        other.mint(address(w), 100e6);
        Auth memory a = _auth(1e6, bytes32(uint256(1)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.AssetNotCapped.selector, 0, address(other)));
        w.authorizePayment(address(other), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
    }

    function test_pay_validityRefused() public {
        Auth memory a = _auth(1e6, bytes32(uint256(1)));
        vm.startPrank(agent);
        vm.expectRevert(W.BadExpiry.selector);
        w.authorizePayment(address(tok), payee, 1e6, 0, block.timestamp, a.nonce); // already expired
        vm.expectRevert(W.BadExpiry.selector);
        w.authorizePayment(address(tok), payee, 1e6, 0, block.timestamp + 1 hours + 1, a.nonce); // too long
        // the end of the current 2-hour bucket (T0 is a bucket start): 1 hour max at T0, 10 minutes later in a bucket
        assertEq(w.paymentDeadline(address(tok)), block.timestamp + 1 hours);
        vm.warp(T0 + 2 hours - 10 minutes);
        assertEq(w.paymentDeadline(address(tok)), T0 + 2 hours);
        vm.expectRevert(W.BadExpiry.selector);
        w.authorizePayment(address(tok), payee, 1e6, 0, T0 + 2 hours + 1, a.nonce); // into the next bucket
        w.authorizePayment(address(tok), payee, 1e6, 0, T0 + 2 hours, a.nonce);
        assertEq(w.paymentDeadline(address(junk)), 0);
        vm.expectRevert(W.BadExpiry.selector);
        w.authorizePayment(address(tok), payee, 1e6, block.timestamp + 60, block.timestamp + 60, a.nonce);
        vm.expectRevert(W.BadConfig.selector);
        w.authorizePayment(address(tok), payee, 0, a.validAfter, a.validBefore, a.nonce); // zero
        vm.stopPrank();
    }

    function test_pay_onlyActiveAgentRegisters() public {
        Auth memory a = _auth(1e6, bytes32(uint256(1)));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, attacker));
        w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, owner));
        w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
        vm.prank(owner);
        w.setPaused(true);
        vm.prank(agent);
        vm.expectRevert(W.WalletPaused.selector);
        w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
    }

    function test_pay_duplicateRefused() public {
        Auth memory a = _auth(1e6, bytes32(uint256(1)));
        bytes32 d = _register(a);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.PaymentExists.selector, d));
        w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
    }

    // ------------------------------------------------------------------------------------------------ refusals at settlement
    function test_pay_otherTermsNotCovered() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes memory sig = _sign(agentKey, _register(a));
        Auth memory b = _auth(10e6, bytes32(uint256(1)));
        b.to = attacker; // wrong payee
        assertFalse(_settle(b, sig));
        b = _auth(10e6, bytes32(uint256(1)));
        b.value = 11e6; // more
        assertFalse(_settle(b, sig));
        b = _auth(10e6, bytes32(uint256(2))); // another nonce
        assertFalse(_settle(b, sig));
        b = _auth(10e6, bytes32(uint256(1)));
        b.validBefore += 1; // another window
        assertFalse(_settle(b, sig));
        assertEq(tok.balanceOf(attacker) + tok.balanceOf(payee), 0);
        assertTrue(_settle(a, sig));
    }

    function test_pay_expiredRefused() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes32 d = _register(a);
        bytes memory sig = _sign(agentKey, d);
        vm.warp(a.validBefore);
        assertEq(w.isValidSignature(d, sig), bytes4(0xffffffff));
        assertFalse(_settle(a, sig));
    }

    function test_pay_revokedOrExpiredAgentOrPausedRefused() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes32 d = _register(a);
        bytes memory sig = _sign(agentKey, d);
        vm.prank(owner);
        w.setPaused(true);
        assertEq(w.isValidSignature(d, sig), bytes4(0xffffffff));
        assertFalse(_settle(a, sig));
        vm.prank(owner);
        w.setPaused(false);
        vm.prank(owner);
        w.revokeAgent(agent);
        assertEq(w.isValidSignature(d, sig), bytes4(0xffffffff));
        assertFalse(_settle(a, sig));
        // re-added with an expiry that has passed by settlement time
        vm.prank(owner);
        w.setAgent(agent, uint64(block.timestamp + 10));
        assertEq(w.isValidSignature(d, sig), bytes4(0x1626ba7e));
        vm.warp(block.timestamp + 11);
        assertFalse(_settle(a, sig));
    }

    function test_pay_capRemovedRefused() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes memory sig = _sign(agentKey, _register(a));
        vm.prank(owner);
        w.removeCap(address(tok));
        assertFalse(_settle(a, sig));
    }

    function test_pay_ownerAndAgentCancel() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes32 d = _register(a);
        bytes memory sig = _sign(agentKey, d);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(W.NotAgent.selector, attacker));
        w.cancelPayment(d);
        vm.prank(owner);
        w.cancelPayment(d);
        assertFalse(_settle(a, sig));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.PaymentNotActive.selector, d));
        w.cancelPayment(d);
        (, uint256 inWindow,) = w.remaining(address(tok));
        assertEq(inWindow, USD_DAY - 10e6, "a cancelled payment stays charged");
        Auth memory b = _auth(5e6, bytes32(uint256(2)));
        bytes32 d2 = _register(b);
        vm.prank(agent);
        w.cancelPayment(d2);
        assertFalse(_settle(b, _sign(agentKey, d2)));
        (,, uint8 st,) = w.payments(d2);
        assertEq(st, w.PAYMENT_CANCELLED());
    }

    function test_pay_signatureMustBeTheRegisteringAgents() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        bytes32 d = _register(a);
        uint256 otherKey = uint256(keccak256("attacker-key"));
        assertFalse(_settle(a, _sign(otherKey, d)), "another key");
        // another active agent of the same wallet cannot sign for this registration
        address agent2 = vm.addr(otherKey);
        vm.prank(owner);
        w.setAgent(agent2, uint64(block.timestamp + 1 days));
        assertFalse(_settle(a, _sign(otherKey, d)), "another agent");
        // malleated (high s) and malformed
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, d);
        bytes memory high = abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        assertEq(w.isValidSignature(d, high), bytes4(0xffffffff));
        assertFalse(_settle(a, high));
        assertEq(w.isValidSignature(d, abi.encodePacked(r, s)), bytes4(0xffffffff));
        assertEq(w.isValidSignature(d, ""), bytes4(0xffffffff));
        assertEq(w.isValidSignature(d, abi.encodePacked(r, s, uint8(29))), bytes4(0xffffffff));
        assertTrue(_settle(a, abi.encodePacked(r, s, v)));
    }

    /// A permit (EIP-2612) or any other message is never signed by the wallet, even by its own agent.
    function test_pay_permitAndOtherDigestsRefused() public {
        uint256 dl = block.timestamp + 1 hours;
        bytes32 sh = keccak256(abi.encode(tok.PERMIT_TYPEHASH(), address(w), attacker, type(uint256).max, 0, dl));
        bytes32 pd = keccak256(abi.encodePacked(hex"1901", tok.DOMAIN_SEPARATOR(), sh));
        bytes memory sig = _sign(agentKey, pd);
        assertEq(w.isValidSignature(pd, sig), bytes4(0xffffffff));
        vm.prank(attacker);
        vm.expectRevert(MockEip3009.InvalidSignature.selector);
        tok.permit(address(w), attacker, type(uint256).max, dl, sig);
        // even right after a real registration
        _register(_auth(1e6, bytes32(uint256(1))));
        assertEq(w.isValidSignature(pd, sig), bytes4(0xffffffff));
        assertEq(tok.allowance(address(w), attacker), 0);
    }

    /// The rolling guarantee at the REAL transfer times: a payment registered late in a bucket and settled at the
    /// last moment, then the full budget again as soon as its charge is released. Both fall in one 1-day interval only
    /// if the settlement could happen after the bucket it was charged in, which validBefore <= paymentDeadline forbids.
    function test_pay_rollingGuaranteeAtSettlementTime() public {
        vm.warp(T0 + 2 hours - 10 minutes); // late in bucket 0 (2-hour buckets)
        Auth memory a = _auth(USD_TX, bytes32(uint256(1)));
        a.validBefore = w.paymentDeadline(address(tok));
        assertEq(a.validBefore, T0 + 2 hours);
        bytes32 d = _register(a);
        vm.warp(a.validBefore - 1); // settled at the last moment
        assertTrue(_settle(a, _sign(agentKey, d)));
        uint256 settledAt = block.timestamp;
        // the charge (bucket 0) is counted through bucket 12; at bucket 13 the full budget is back
        vm.warp(T0 + 13 * 2 hours);
        for (uint256 i = 0; i < 3; ++i) {
            vm.prank(agent);
            w.execute(
                _one(
                    W.Call(
                        address(tok),
                        0,
                        abi.encodeCall(MockERC20.transfer, (payee, i < 2 ? USD_TX : USD_DAY - 2 * USD_TX))
                    )
                )
            );
        }
        // the payment left before the start of the 1-day interval that holds the later spends
        assertLt(settledAt + 1 days, block.timestamp);
        assertEq(tok.balanceOf(payee), USD_TX + USD_DAY);
    }

    function test_pay_gas() public {
        Auth memory a = _auth(10e6, bytes32(uint256(1)));
        vm.prank(agent);
        uint256 g = gasleft();
        bytes32 d = w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce);
        uint256 reg = g - gasleft();
        bytes memory sig = _sign(agentKey, d);
        g = gasleft();
        w.isValidSignature(d, sig);
        uint256 check = g - gasleft();
        g = gasleft();
        assertTrue(_settle(a, sig));
        uint256 settle = g - gasleft();
        console2.log("AgentWalletV2Gas authorizePayment (1 capped token)", reg);
        console2.log("AgentWalletV2Gas isValidSignature", check);
        console2.log("AgentWalletV2Gas transferWithAuthorization via ERC-1271 (mock token)", settle);
        assertLt(reg, 200_000);
    }

    // ------------------------------------------------------------------------------------------------ fuzz
    /// No hash and signature is ever valid unless the hash was registered.
    function testFuzz_pay_unregisteredNeverValid(bytes32 h, bytes calldata sig) public {
        _register(_auth(1e6, bytes32(uint256(1))));
        vm.assume(h != _structDigest(_auth(1e6, bytes32(uint256(1)))));
        assertEq(w.isValidSignature(h, sig), bytes4(0xffffffff));
        assertEq(w.isValidSignature(h, _sign(agentKey, h)), bytes4(0xffffffff));
    }

    /// Whatever the agent registers and settles, the token's outflow in a window never exceeds perPeriod.
    function testFuzz_pay_neverAboveCaps(uint64[6] calldata amts) public {
        uint256 ok;
        for (uint256 i = 0; i < amts.length; ++i) {
            Auth memory a = _auth(uint256(amts[i]) % (USD_TX * 2) + 1, bytes32(i + 1));
            vm.prank(agent);
            try w.authorizePayment(address(tok), a.to, a.value, a.validAfter, a.validBefore, a.nonce) returns (
                bytes32 d
            ) {
                assertTrue(_settle(a, _sign(agentKey, d)));
                ok += a.value;
            } catch {}
        }
        assertEq(tok.balanceOf(payee), ok);
        assertLe(ok, USD_DAY);
    }
}
