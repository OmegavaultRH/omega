// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PrivacyTestBase} from "../../privacy/PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {IWithdrawVerifier} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {WithdrawVerifier} from "../../../src/privacy/generated/WithdrawVerifier.sol";
import {RagequitVerifier} from "../../../src/privacy/generated/RagequitVerifier.sol";
import {WithdrawPQVerifier} from "../../../src/privacy/generated/WithdrawPQVerifier.sol";
import {TestOnlyAcceptAllWithdrawVerifier} from "../../privacy/PrivacyMocks.sol";

/// Red team round 4 (2026-12), circuits <-> verifier binding, Solidity side. Updated 2026-12-16 for PLONK.
///  - Malleability: the Groth16 (-A, -B, C) trick has no PLONK analogue (every commitment enters the Fiat-Shamir
///    transcript). Negated or swapped commitments are refused; and in any case a spend is keyed by the nullifier hash,
///    never by the proof, so a second valid proof of the same statement cannot spend twice.
///  - Field aliasing: every public signal s and s + r name the same field element. The pools key nullifiers,
///    commitments and roots by the raw uint256. The snarkjs PLONK verifier does NOT range-check public signals (it
///    hashes them unreduced into the transcript), so the pools refuse s >= r themselves (InvalidPublicSignal), before
///    and independently of the verifier: shown here with a verifier that accepts every proof.
///  - Proof coordinates / evaluations >= the field must be refused by the verifier.
contract RT4ProofMalleabilityTest is PrivacyTestBase {
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    OmegaPrivacyPool internal pool;
    WithdrawVerifier internal verifier;

    function setUp() public {
        _baseSetUp();
        verifier = new WithdrawVerifier();
        pool = _deployPool(_addr("poolNative"), address(0), IWithdrawVerifier(address(verifier)));
    }

    function _depositAllNative() internal {
        for (uint256 i = 0; i < 3; i++) {
            string memory p = string.concat(".native.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(p, ".depositor"));
            uint256 amount = _u(string.concat(p, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            pool.deposit{value: amount}(address(0), amount, _u(string.concat(p, ".precommitment")));
        }
        vm.prank(postman);
        pool.setAspRoot(_u(".native.aspRoot"), bytes32("asp"));
    }

    /// Negates the y coordinate of the G1 commitment at word `i` (x at i, y at i + 1).
    function _negPoint(uint256[24] memory p, uint256 i) internal pure returns (uint256[24] memory n) {
        for (uint256 k = 0; k < 24; ++k) n[k] = p[k]; // copy: memory arrays alias
        n[i + 1] = (Q - p[i + 1]) % Q;
    }

    function test_negatedCommitments_refused_andNoDoubleSpend() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        uint256[6] memory pub = _pub6(f);
        assertTrue(verifier.verifyProof(f.proof, pub));
        // every one of the 9 commitments negated: refused
        for (uint256 k = 0; k < 9; ++k) {
            assertFalse(verifier.verifyProof(_negPoint(f.proof, 2 * k), pub), "negated commitment accepted");
        }
        // A and B negated together (the Groth16 shape): refused
        assertFalse(verifier.verifyProof(_negPoint(_negPoint(f.proof, 0), 2), pub));
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, pub);
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.withdraw(f.w, f.proof, pub);
    }

    function test_frontRun_sameProofOtherWithdrawal_refused() public {
        // A front-runner can only submit a pending proof with the same Withdrawal (context binds processor,
        // recipient, fee recipient, relay fee and data), so the payout is unchanged.
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        uint256[6] memory pub = _pub6(f);
        address thief = makeAddr("thief");
        PrivacyPoolBase.Withdrawal memory w2 = _w(".native.withdrawals.full").w; // fresh copy (memory aliasing)
        w2.recipient = thief;
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        pool.withdraw(w2, f.proof, pub);
        w2 = _w(".native.withdrawals.full").w;
        w2.processor = thief;
        vm.prank(thief);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        pool.withdraw(w2, f.proof, pub);
        uint256 before = f.w.recipient.balance;
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, pub);
        assertEq(f.w.recipient.balance - before, _u(".native.withdrawals.full.withdrawnValue") - f.w.relayFee);
    }

    function test_aliasedNullifier_afterSpend_isRefused() public {
        _depositAllNative();
        // full withdrawal without a change note, so the only fresh key in a replay is the aliased nullifier hash
        WFix memory f = _w(".native.withdrawals.fullNoChange");
        assertEq(f.pub[0], 0);
        uint256[6] memory pub = _pub6(f);
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, pub);
        // nullifier hash + r is a fresh mapping key: the pool's field check stops it
        pub[1] = pub[1] + R;
        assertFalse(pool.spentNullifiers(pub[1]));
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.withdraw(f.w, f.proof, pub);
    }

    /// Even with a verifier that accepts everything, an aliased signal never reaches it.
    function test_aliasedSignals_refusedByPoolBeforeVerifier() public {
        OmegaPrivacyPool open = _deployPool(
            makeAddr("accept-all-pool"), address(0), IWithdrawVerifier(address(new TestOnlyAcceptAllWithdrawVerifier()))
        );
        WFix memory f = _w(".native.withdrawals.full");
        for (uint256 i = 0; i < 6; i++) {
            uint256[6] memory p = _pub6(f);
            p[i] = p[i] + R;
            vm.prank(f.w.processor);
            vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
            open.withdraw(f.w, f.proof, p);
        }
    }

    function test_aliasedSignals_and_badEncodings_refusedByEveryVerifier() public {
        WFix memory f = _w(".native.withdrawals.full");
        uint256[6] memory pub = _pub6(f);
        assertTrue(verifier.verifyProof(f.proof, pub));
        for (uint256 i = 0; i < 6; i++) {
            uint256[6] memory p = abi.decode(abi.encode(pub), (uint256[6])); // copy (memory arrays alias)
            p[i] = p[i] + R;
            assertFalse(verifier.verifyProof(f.proof, p), "withdraw alias accepted");
        }
        // proof words >= the field (coordinates: + q; evaluations: + r)
        for (uint256 k = 0; k < 24; ++k) {
            uint256[24] memory m = _w(".native.withdrawals.full").proof;
            m[k] = m[k] + (k < 18 ? Q : R);
            assertFalse(verifier.verifyProof(m, pub), "non-canonical proof word accepted");
        }

        RagequitVerifier rq = new RagequitVerifier();
        (uint256[24] memory rp, uint256[5] memory rpub) = _rqFix(".native.ragequits.carol");
        assertTrue(rq.verifyProof(rp, rpub));
        assertFalse(rq.verifyProof(_negPoint(rp, 0), rpub), "negated ragequit proof accepted");
        for (uint256 i = 0; i < 5; i++) {
            uint256[5] memory p = abi.decode(abi.encode(rpub), (uint256[5])); // copy (memory arrays alias)
            p[i] = p[i] + R;
            assertFalse(rq.verifyProof(rp, p), "ragequit alias accepted");
        }

        WithdrawPQVerifier pqv = new WithdrawPQVerifier();
        WFix memory g = _w(".pq.withdrawals.partial");
        uint256[7] memory qpub = _pub7(g);
        assertTrue(pqv.verifyProof(g.proof, qpub));
        for (uint256 i = 0; i < 7; i++) {
            uint256[7] memory p = abi.decode(abi.encode(qpub), (uint256[7])); // copy (memory arrays alias)
            p[i] = p[i] + R;
            assertFalse(pqv.verifyProof(g.proof, p), "pq alias accepted");
        }
    }

    function test_ragequit_aliasedSignal_andReplay_refused() public {
        _depositAllNative();
        (uint256[24] memory rp, uint256[5] memory rpub) = _rqFix(".native.ragequits.carol");
        address carol = _addr("carol");
        uint256[5] memory alias_ = [rpub[0], rpub[1], rpub[2], rpub[3], rpub[4]]; // copy: memory arrays alias
        alias_[1] = alias_[1] + R;
        vm.prank(carol);
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(rp, alias_);
        vm.prank(carol);
        pool.ragequit(rp, rpub);
        vm.prank(carol);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(rp, rpub);
    }
}
