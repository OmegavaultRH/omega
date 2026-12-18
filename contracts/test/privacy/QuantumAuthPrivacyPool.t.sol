// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {PrivacyTestBase} from "./PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../src/privacy/QuantumAuthPrivacyPool.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {IWithdrawPQVerifier} from "../../src/privacy/interfaces/IPoseidon.sol";
import {WithdrawPQVerifier} from "../../src/privacy/generated/WithdrawPQVerifier.sol";
import {TestOnlyMockPQVerifier} from "./PrivacyMocks.sol";

/// Uses a TEST-ONLY mock PQ verifier (not ML-DSA). Real ML-DSA verification is the vault track's Stylus verifier.
contract QuantumAuthPrivacyPoolTest is PrivacyTestBase {
    QuantumAuthPrivacyPool internal pool;
    TestOnlyMockPQVerifier internal pq;

    function setUp() public {
        _baseSetUp();
        pq = new TestOnlyMockPQVerifier();
        address at = _addr("poolPq");
        deployCodeTo(
            "QuantumAuthPrivacyPool.sol:QuantumAuthPrivacyPool",
            abi.encode(
                address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3,
                IWithdrawPQVerifier(address(new WithdrawPQVerifier())), IPoolPQVerifier(address(pq))
            , address(0)),
            at
        );
        pool = QuantumAuthPrivacyPool(at);
        for (uint256 i = 0; i < 2; i++) {
            string memory p = string.concat(".pq.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(p, ".depositor"));
            uint256 amount = _u(string.concat(p, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            assertEq(pool.deposit{value: amount}(address(0), amount, _u(string.concat(p, ".precommitment"))), _u(string.concat(p, ".commitment")));
        }
        vm.prank(postman);
        pool.setAspRoot(_u(".pq.aspRoot"), 0);
    }

    function _authPk(string memory p) internal view returns (bytes memory) {
        return vm.parseJsonBytes(fx, string.concat(p, ".authPk"));
    }

    function _call(WFix memory f, bytes memory pk, bytes memory sig) internal {
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, sig);
    }

    function test_pq_withdrawWithValidAuthorization() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = _authPk(".pq.withdrawals.partial");
        assertEq(pool.authKeyHashOf(pk), f.pub[6]);
        bytes memory sig = pq.sign(pk, pool.withdrawAuthMessage(_pub7(f)));
        uint256 g = gasleft();
        _call(f, pk, sig);
        console2.log("gas: PQ-auth withdraw (mock PQ verifier, excludes real ML-DSA cost)", g - gasleft());
        assertEq(f.w.recipient.balance, 0.25 ether - f.w.relayFee);
        assertGe(address(pool).balance, pool.totalNoteValue() + pool.accruedFees());
    }

    /// Circuit revision 1 (RT-10): a PQ full withdrawal with skipChange inserts no leaf; still needs the PQ signature.
    function test_pq_fullNoChangeInsertsNoLeaf() public {
        WFix memory f = _w(".pq.withdrawals.fullNoChange");
        bytes memory pk = _authPk(".pq.withdrawals.fullNoChange");
        assertEq(f.pub[0], 0);
        uint32 leaves = pool.nextLeafIndex();
        vm.prank(f.w.processor);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, hex"00");
        _call(f, pk, pq.sign(pk, pool.withdrawAuthMessage(_pub7(f))));
        assertEq(pool.nextLeafIndex(), leaves);
        assertEq(f.w.recipient.balance, f.pub[2] - f.w.relayFee);
        assertGe(address(pool).balance, pool.totalNoteValue() + pool.accruedFees());
    }

    function test_pq_revert_validZkProofButNoPQSignature() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = _authPk(".pq.withdrawals.partial");
        vm.prank(f.w.processor);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, "");
    }

    function test_pq_revert_otherKeyCannotAuthorize() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory other = bytes("TEST-ONLY attacker key");
        bytes memory sig = pq.sign(other, pool.withdrawAuthMessage(_pub7(f)));
        vm.prank(f.w.processor);
        vm.expectRevert(QuantumAuthPrivacyPool.AuthKeyMismatch.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), other, sig);
        // claiming the attacker's key hash in the public signals breaks the ZK proof
        f.pub[6] = pool.authKeyHashOf(other);
        sig = pq.sign(other, pool.withdrawAuthMessage(_pub7(f)));
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), other, sig);
    }

    function test_pq_revert_signatureBoundToStatement() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = _authPk(".pq.withdrawals.partial");
        uint256[7] memory signed = _pub7(f);
        signed[2] = 1 ether; // key holder signed a different amount
        bytes memory sig = pq.sign(pk, pool.withdrawAuthMessage(signed));
        vm.prank(f.w.processor);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, sig);
    }

    function test_pq_revert_signatureNotReplayableAcrossChains() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = _authPk(".pq.withdrawals.partial");
        bytes memory sig = pq.sign(pk, pool.withdrawAuthMessage(_pub7(f)));
        vm.chainId(4663);
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, sig);
        // even with a re-bound context, the chain id inside the signed message changes
        assertTrue(keccak256(pool.withdrawAuthMessage(_pub7(f))) != keccak256(_msgOn31337(f)));
    }

    function _msgOn31337(WFix memory f) internal returns (bytes memory m) {
        uint256 id = block.chainid;
        vm.chainId(31337);
        m = pool.withdrawAuthMessage(_pub7(f));
        vm.chainId(id);
    }

    struct RQ {
        uint256 v;
        uint256 label;
        uint256 n;
        uint256 s;
        uint256 nh;
        bytes pk;
    }

    function _rq() internal view returns (RQ memory r) {
        r.v = _u(".pq.deposits[0].value");
        r.label = _u(".pq.deposits[0].label");
        r.n = _u(".pq.deposits[0].nullifier");
        r.s = _u(".pq.deposits[0].secret");
        r.nh = _u(".pq.deposits[0].nullifierHash");
        r.pk = vm.parseJsonBytes(fx, ".pq.deposits[0].authPk");
    }

    function _ragequit(address who, RQ memory r, bytes memory pk, bytes memory sig) internal {
        vm.prank(who);
        pool.ragequit(r.v, r.label, r.n, r.s, pk, sig);
    }

    function _sig(RQ memory r, bytes memory key, address depositor) internal view returns (bytes memory) {
        return pq.sign(key, pool.ragequitAuthMessage(r.v, r.label, r.nh, depositor));
    }

    function test_pq_ragequitRequiresPQSignature() public {
        address alice = _addr("alice");
        RQ memory r = _rq();
        // depositor with ECDSA (msg.sender) alone cannot exit
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        _ragequit(alice, r, r.pk, "");
        // a valid signature naming another address does not let that address exit
        bytes memory sigBob = _sig(r, r.pk, _addr("bob"));
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        _ragequit(_addr("bob"), r, r.pk, sigBob);
        // a different PQ key changes the precommitment -> unknown commitment
        bytes memory other = bytes("TEST-ONLY attacker key");
        bytes memory sigOther = _sig(r, other, alice);
        vm.expectRevert(PrivacyPoolBase.UnknownCommitment.selector);
        _ragequit(alice, r, other, sigOther);
        // correct key + depositor works
        _ragequit(alice, r, r.pk, _sig(r, r.pk, alice));
        assertEq(alice.balance, r.v);
    }

    function test_pq_noClassicalOnlyEntryPoints() public {
        // the classical pool's 4-argument ragequit and 6-signal withdraw do not exist on the PQ pool
        (bool ok,) = address(pool).call(abi.encodeWithSelector(OmegaPrivacyPool.ragequit.selector, 1, 2, 3, 4));
        assertFalse(ok);
        (ok,) = address(pool).call(abi.encodeWithSelector(OmegaPrivacyPool.withdraw.selector));
        assertFalse(ok);
        (ok,) = address(pool).call{value: 1}("");
        assertFalse(ok);
    }

    function test_pq_constructorRequiresPQVerifier() public {
        IWithdrawPQVerifier zk = IWithdrawPQVerifier(address(new WithdrawPQVerifier()));
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new QuantumAuthPrivacyPool(address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, zk, IPoolPQVerifier(address(0)), address(0));
        // an EOA "verifier" is rejected too (no silent always-true / always-false address)
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new QuantumAuthPrivacyPool(address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, zk, IPoolPQVerifier(makeAddr("eoa")), address(0));
    }
}
