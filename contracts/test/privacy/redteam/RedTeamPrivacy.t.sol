// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Red-team PoCs / regression tests for the privacy pools.
// EXPERIMENTAL / LOCAL ONLY. Internal review, not an audit.

import {console2} from "forge-std/console2.sol";
import {PrivacyTestBase} from "../PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../../src/privacy/QuantumAuthPrivacyPool.sol";
import {IFeeSink} from "../../../src/privacy/interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "../../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {IWithdrawVerifier, IWithdrawPQVerifier} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {WithdrawVerifier} from "../../../src/privacy/generated/WithdrawVerifier.sol";
import {WithdrawPQVerifier} from "../../../src/privacy/generated/WithdrawPQVerifier.sol";
import {ReentrantRecipient, TestOnlyMockPQVerifier} from "../PrivacyMocks.sol";

contract RedTeamPrivacyTest is PrivacyTestBase {
    /// BN254 scalar field order r (EIP-196/197; equals `r` in the snarkjs verifiers).
    uint256 internal constant BN254_R =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// BN254 base field order q.
    uint256 internal constant BN254_Q =
        21888242871839275222246405745257275088696311157297823662689037894645226208583;

    OmegaPrivacyPool internal pool;
    WithdrawVerifier internal verifier;

    function setUp() public {
        _baseSetUp();
        verifier = new WithdrawVerifier();
        // Ragequit through the TEST-ONLY preimage verifier: these checks exercise the pool's bookkeeping with arbitrary
        // notes. Real ragequit proofs: OmegaPrivacyPool.t.sol and test/redteam2/privacy/RT2RagequitPreimage.t.sol.
        pool = _deployPool(_addr("poolNative"), address(0), IWithdrawVerifier(address(verifier)), rqPreimage);
    }

    // ------------------------------------------------------------------ helpers
    function _depositAll(OmegaPrivacyPool p, bool publishAsp) internal {
        for (uint256 i = 0; i < 3; i++) {
            string memory k = string.concat(".native.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(k, ".depositor"));
            uint256 amount = _u(string.concat(k, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            p.deposit{value: amount}(address(0), amount, _u(string.concat(k, ".precommitment")));
        }
        if (publishAsp) {
            vm.prank(postman);
            p.setAspRoot(_u(".native.aspRoot"), bytes32("asp"));
        }
    }

    function _expectRevert(OmegaPrivacyPool p, address sender, WFix memory f, bytes4 sel) internal {
        vm.prank(sender);
        vm.expectRevert(sel);
        p.withdraw(f.w, f.proof, _pub6(f));
    }

    /// Off-curve points make the bn254 precompiles burn all forwarded gas (see threat model §5), so cap the call.
    function _expectRevertCapped(WFix memory f, bytes4 sel) internal {
        vm.prank(f.w.processor);
        vm.expectRevert(sel);
        pool.withdraw{gas: 10_000_000}(f.w, f.proof, _pub6(f));
    }

    // ================================================================== RT-01 field modulus
    function test_RT01_fieldConstantIsBn254ScalarField() public view {
        assertEq(pool.SNARK_SCALAR_FIELD(), BN254_R, "pool modulus != BN254 r");
        // the snarkjs verifier rejects public signals >= r: r - 1 passes the field check, r does not
        assertEq(BN254_R, 21888242871839275222246405745257275088548364400416034343698204186575808495617);
    }

    function test_RT01_scopeLabelContextReducedModR() public {
        uint256 scope = uint256(keccak256(abi.encodePacked(address(pool), block.chainid, address(0)))) % BN254_R;
        assertEq(pool.SCOPE(), scope, "SCOPE not reduced mod r");
        _depositAll(pool, true);
        assertEq(_u(".native.deposits[0].label"), uint256(keccak256(abi.encodePacked(scope, uint256(1)))) % BN254_R);
        WFix memory f = _w(".native.withdrawals.full");
        uint256 ctx = uint256(
            keccak256(
                abi.encode(
                    pool.CONTEXT_DOMAIN(), block.chainid, address(pool), scope, f.w.processor, f.w.recipient,
                    f.w.feeRecipient, f.w.relayFee, keccak256(f.w.data)
                )
            )
        ) % BN254_R;
        assertEq(pool.computeContext(f.w), ctx, "context not reduced mod r");
        assertEq(f.pub[5], ctx);
    }

    /// Before the fix a precommitment in [r, M) was accepted: the note's commitment then hashes the reduced value,
    /// which nobody can open, so the deposit could never be withdrawn nor ragequit (funds locked).
    function test_RT01_depositRejectsNonCanonicalPrecommitment() public {
        address u = makeAddr("depositor");
        vm.deal(u, 1 ether);
        vm.startPrank(u);
        vm.expectRevert(PrivacyPoolBase.InvalidPrecommitment.selector);
        pool.deposit{value: 0.1 ether}(address(0), 0.1 ether, BN254_R);
        vm.expectRevert(PrivacyPoolBase.InvalidPrecommitment.selector);
        pool.deposit{value: 0.1 ether}(address(0), 0.1 ether, BN254_R + 12345);
        pool.deposit{value: 0.1 ether}(address(0), 0.1 ether, BN254_R - 1); // largest canonical value still accepted
        vm.stopPrank();
    }

    /// Before the fix the postman could publish an ASP root >= r that no proof can ever match (verifier field check).
    function test_RT01_setAspRootRejectsNonCanonicalRoot() public {
        vm.startPrank(postman);
        vm.expectRevert(PrivacyPoolBase.InvalidRoot.selector);
        pool.setAspRoot(BN254_R, bytes32(0));
        pool.setAspRoot(BN254_R - 1, bytes32(0));
        vm.stopPrank();
    }

    // ================================================================== RT-02 relay fee to 0x0
    /// A valid proof whose context names feeRecipient = 0x0 with a non-zero fee burned the fee (native pool).
    function test_RT02_relayFeeToZeroFeeRecipientRejected() public {
        _depositAll(pool, true);
        WFix memory f = _w(".native.withdrawals.zeroFeeRecipient");
        assertEq(f.w.feeRecipient, address(0));
        assertGt(f.w.relayFee, 0);
        _expectRevert(pool, f.w.processor, f, PrivacyPoolBase.InvalidRecipient.selector);
    }

    // ================================================================== RT-03 aliasing in ragequit / nullifier encoding
    function test_RT03_poseidonContractsReduceInputsModR() public view {
        // documents the behaviour the aliasing analysis relies on
        assertEq(h1.poseidon([uint256(7) + BN254_R]), h1.poseidon([uint256(7)]));
        assertEq(h2.poseidon([uint256(7) + BN254_R, uint256(9)]), h2.poseidon([uint256(7), uint256(9)]));
        assertLt(h1.poseidon([type(uint256).max]), BN254_R);
    }

    function test_RT03_ragequitAliasedInputsCannotDoubleSpendOrInflate() public {
        _depositAll(pool, false);
        address carol = _addr("carol");
        uint256 v = _u(".native.deposits[2].value");
        uint256 label = _u(".native.deposits[2].label");
        uint256 n = _u(".native.deposits[2].nullifier");
        uint256 s = _u(".native.deposits[2].secret");
        (uint256[24] memory rq, uint256[5] memory pub) = _rqPre(pool, carol, v, label, n, s);
        vm.startPrank(carol);
        // value + r: rejected explicitly (every public signal must be < r), before any hashing or transfer
        uint256[5] memory bad = [pub[0], pub[1], pub[2], pub[3], pub[4]]; // copy (memory arrays alias)
        bad[2] = v + BN254_R;
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(rq, bad);
        // label + r: would be a different depositors[] key; refused as a non-field signal
        bad = [pub[0], pub[1], pub[2], pub[3], pub[4]];
        bad[3] = label + BN254_R;
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(rq, bad);
        pool.ragequit(rq, pub);
        // circuit revision 2: nullifier and secret are private witness values now; the public nullifier hash is
        // spent, and an aliased hash (+ r) is not a field element, so no proof can carry it
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(rq, pub);
        bad = [pub[0], pub[1], pub[2], pub[3], pub[4]];
        bad[1] = pub[1] + BN254_R;
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(rq, bad);
        vm.stopPrank();
        assertEq(carol.balance, v);
    }

    function test_RT03_withdrawThenRagequitWithAliasedNullifier() public {
        _depositAll(pool, true);
        WFix memory f = _w(".native.withdrawals.full"); // spends bob's deposit
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
        (uint256[24] memory rq, uint256[5] memory pub) = _rqPre(
            pool, _addr("bob"), _u(".native.deposits[1].value"), _u(".native.deposits[1].label"),
            _u(".native.deposits[1].nullifier"), _u(".native.deposits[1].secret")
        );
        vm.prank(_addr("bob"));
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(rq, pub);
    }

    // ================================================================== RT-05 cross-pool replay
    function test_RT05_proofNotReplayableOnSiblingPoolSharingVerifier() public {
        _depositAll(pool, true);
        OmegaPrivacyPool sibling =
            _deployPool(address(0xA0B0C0), address(0), IWithdrawVerifier(address(verifier)), rqPreimage);
        _depositAll(sibling, true); // same depositors, same precommitments: labels differ (scope), so roots differ
        assertTrue(sibling.SCOPE() != pool.SCOPE());
        assertTrue(sibling.currentRoot() != pool.currentRoot());
        WFix memory f = _w(".native.withdrawals.full");
        _expectRevert(sibling, f.w.processor, f, PrivacyPoolBase.ContextMismatch.selector);
        f.pub[5] = sibling.computeContext(f.w);
        _expectRevert(sibling, f.w.processor, f, PrivacyPoolBase.UnknownStateRoot.selector);
        // and the original still works
        f = _w(".native.withdrawals.full");
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
    }

    // ================================================================== RT-06 front-running
    function test_RT06_mempoolCopyCannotRedirectFunds() public {
        _depositAll(pool, true);
        WFix memory f = _w(".native.withdrawals.full");
        address thief = makeAddr("thief");
        // 1. replay the exact calldata from another sender
        _expectRevert(pool, thief, f, PrivacyPoolBase.NotProcessor.selector);
        // 2. make itself the processor / recipient / fee recipient, keep the context -> mismatch
        f.w.processor = thief;
        f.w.recipient = thief;
        f.w.feeRecipient = thief;
        _expectRevert(pool, thief, f, PrivacyPoolBase.ContextMismatch.selector);
        // 3. recompute the context for its own parameters -> proof no longer verifies
        f.pub[5] = pool.computeContext(f.w);
        _expectRevert(pool, thief, f, PrivacyPoolBase.InvalidProof.selector);
        // 4. raise the relay fee only
        f = _w(".native.withdrawals.full");
        f.w.relayFee = f.pub[2];
        _expectRevert(pool, f.w.processor, f, PrivacyPoolBase.ContextMismatch.selector);
    }

    // ================================================================== RT-07 cross-function reentrancy
    function test_RT07_reentrantRecipientCannotDepositOrRagequitMidWithdraw() public {
        _depositAll(pool, true);
        WFix memory f = _w(".native.withdrawals.reentrant");
        deployCodeTo("PrivacyMocks.sol:ReentrantRecipient", f.w.recipient);
        ReentrantRecipient att = ReentrantRecipient(payable(f.w.recipient));
        att.arm(address(pool), abi.encodeCall(PrivacyPoolBase.deposit, (address(0), 0, 777)));
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
        assertTrue(att.attempted());
        assertFalse(att.reentered());
        assertEq(bytes4(att.lastRevert()), PrivacyPoolBase.Reentrancy.selector);
        assertGe(address(pool).balance, pool.totalNoteValue() + pool.accruedFees());
    }

    // ================================================================== RT-08 root-history eviction (fixed in circuit revision 1)
    /// Before circuit revision 1: 64 one-wei deposits (58.8 M gas, ~0.0012 ETH at 0.02 gwei, 64 wei principal) evicted every
    /// pending root. Now: deposits below MIN_DEPOSIT revert, and the history holds 1,024 roots, so the griefer
    /// needs 1,024 funded deposits. Gas and capital are measured here.
    function test_RT08_rootEvictionGriefingCost() public {
        _depositAll(pool, true);
        WFix memory f = _w(".native.withdrawals.full");
        uint256 pendingRoot = f.pub[3];
        address g = makeAddr("griefer");
        uint256 H = pool.ROOT_HISTORY_SIZE();
        uint256 minDep = pool.MIN_DEPOSIT();
        assertEq(H, 1024);
        vm.deal(g, H * minDep + 1 ether);
        uint256 startBal = g.balance;

        // the old attack (1-wei deposits) is refused outright
        vm.prank(g);
        vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        pool.deposit{value: 1}(address(0), 1, 4999);
        vm.prank(g);
        vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        pool.deposit{value: minDep - 1}(address(0), minDep - 1, 4999);

        uint256 gasDeposits;
        uint256 feeBefore = pool.accruedFees();
        for (uint256 i = 1; i <= H; i++) {
            uint256 pre = h2.poseidon([5000 + i, 9000 + i]);
            vm.prank(g);
            uint256 before = gasleft();
            pool.deposit{value: minDep}(address(0), minDep, pre);
            gasDeposits += before - gasleft();
            if (i == H - 1) assertTrue(pool.isKnownRoot(pendingRoot), "H-1 inserts must not evict");
        }
        assertFalse(pool.isKnownRoot(pendingRoot), "H inserts evict");
        _expectRevert(pool, f.w.processor, f, PrivacyPoolBase.UnknownStateRoot.selector);
        uint256 vettingFees = pool.accruedFees() - feeBefore;
        console2.log("RT-08 after: deposits needed", H);
        console2.log("RT-08 after: gas for the deposits", gasDeposits);
        console2.log("RT-08 after: ETH-wei gas cost at 0.02 gwei", gasDeposits * 0.02 gwei);
        console2.log("RT-08 after: principal locked (wei)", H * minDep);
        console2.log("RT-08 after: non-refundable vetting fees (wei)", vettingFees);
        assertEq(startBal - g.balance, H * minDep);
        assertEq(vettingFees, H * ((minDep * FEE_BPS) / 10_000));

        // the griefer can recover principal minus fees by ragequitting each note. The whole loop does not fit the
        // test's ~1.07 B gas budget, so measure 64 notes and extrapolate (logged), checking the refund per note.
        uint256 gasRagequit;
        uint256 noteValue = minDep - (minDep * FEE_BPS) / 10_000;
        uint256 sample = 64;
        for (uint256 i = 1; i <= sample; i++) {
            uint256 label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), uint256(3 + i)))) % BN254_R;
            (uint256[24] memory rq, uint256[5] memory pub) =
                _rqPre(pool, g, noteValue, label, 5000 + i, 9000 + i);
            vm.prank(g);
            uint256 before = gasleft();
            pool.ragequit(rq, pub);
            gasRagequit += before - gasleft();
        }
        console2.log("RT-08 after: gas to ragequit 64 griefing notes", gasRagequit);
        console2.log("RT-08 after: extrapolated gas to ragequit all 1024", gasRagequit * H / sample);
        assertEq(startBal - g.balance, H * minDep - sample * noteValue, "each ragequit refunds the note value");
    }

    // ================================================================== RT-09 precommitment front-run (accepted, now costs MIN_DEPOSIT)
    function test_RT09_precommitmentFrontRunGriefing() public {
        uint256 pre = _u(".native.deposits[0].precommitment");
        address attacker = _addr("attacker");
        uint256 minDep = pool.MIN_DEPOSIT();
        vm.deal(attacker, minDep);
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        pool.deposit{value: 1}(address(0), 1, pre);
        vm.prank(attacker);
        pool.deposit{value: minDep}(address(0), minDep, pre);
        address alice = _addr("alice");
        uint256 amount = _u(".native.deposits[0].amount");
        vm.deal(alice, amount);
        vm.prank(alice);
        vm.expectRevert(PrivacyPoolBase.PrecommitmentReused.selector);
        pool.deposit{value: amount}(address(0), amount, pre);
        assertEq(alice.balance, amount, "victim loses only gas");
        // attacker cannot recover its MIN_DEPOSIT without the preimage it copied: the grief now burns it
        uint256 attackerLabel = uint256(keccak256(abi.encodePacked(pool.SCOPE(), uint256(1)))) % BN254_R;
        (uint256[24] memory rq, uint256[5] memory pub) =
            _rqPre(pool, attacker, minDep - (minDep * FEE_BPS) / 10_000, attackerLabel, 1, 2);
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.UnknownCommitment.selector);
        pool.ragequit(rq, pub);
        assertEq(attacker.balance, 0);
    }

    // ================================================================== RT-10 tree capacity (fixed in circuit revision 1)
    /// slot 43 packs rootCount (bytes 0..8) and nextLeafIndex (bytes 8..12); see `forge inspect ... storageLayout`
    function _setNextLeafIndex(OmegaPrivacyPool p, uint32 idx) internal {
        bytes32 slot = bytes32(uint256(43));
        uint256 word = uint256(vm.load(address(p), slot));
        word = (word & ~(uint256(type(uint32).max) << 64)) | (uint256(idx) << 64);
        vm.store(address(p), slot, bytes32(word));
        assertEq(p.nextLeafIndex(), idx);
    }

    /// Deposits stop at DEPOSIT_CAPACITY; the reserve keeps partial withdrawals working afterwards.
    function test_RT10_depositsCloseAtCapacityWithdrawalsContinue() public {
        _depositAll(pool, true);
        uint32 cap = pool.DEPOSIT_CAPACITY();
        assertEq(uint256(cap), (1 << 20) - (1 << 18));
        _setNextLeafIndex(pool, cap - 1);
        assertTrue(pool.depositsOpen());
        address u = makeAddr("lastDepositor");
        vm.deal(u, 1 ether);
        vm.prank(u);
        vm.expectEmit(address(pool));
        emit PrivacyPoolBase.DepositsClosed(cap);
        pool.deposit{value: 0.1 ether}(address(0), 0.1 ether, 31337);
        assertFalse(pool.depositsOpen());
        vm.prank(u);
        vm.expectRevert(PrivacyPoolBase.DepositCapacityReached.selector);
        pool.deposit{value: 0.1 ether}(address(0), 0.1 ether, 31338);
        assertEq(pool.freeLeaves(), pool.CHANGE_LEAF_RESERVE());
        // private withdrawals with a change note still work from the reserve
        WFix memory p = _w(".native.withdrawals.partial");
        vm.prank(p.w.processor);
        pool.withdraw(p.w, p.proof, _pub6(p));
        assertEq(pool.freeLeaves(), pool.CHANGE_LEAF_RESERVE() - 1);
    }

    /// Before circuit revision 1 a full tree blocked every private withdrawal. Now a full withdrawal with skipChange inserts no
    /// leaf and still works; ragequit works; after both, nothing is left in the pool (no stuck funds).
    function test_RT10_treeFullBlocksWithdrawButRagequitRemains() public {
        _depositAll(pool, true);
        _setNextLeafIndex(pool, uint32(1 << 20));
        assertEq(pool.freeLeaves(), 0);
        // anything that needs a change leaf is refused
        WFix memory part = _w(".native.withdrawals.partial");
        _expectRevert(pool, part.w.processor, part, PrivacyPoolBase.TreeFull.selector);
        WFix memory fullWithChange = _w(".native.withdrawals.full");
        _expectRevert(pool, fullWithChange.w.processor, fullWithChange, PrivacyPoolBase.TreeFull.selector);
        // full private withdrawal without a change note (carol's note) succeeds
        WFix memory f = _w(".native.withdrawals.fullNoChange");
        assertEq(f.pub[0], 0);
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
        assertEq(f.w.recipient.balance, f.pub[2] - f.w.relayFee);
        // alice and bob exit by ragequit (their fixtures are not skipChange proofs)
        address alice = _addr("alice");
        (uint256[24] memory rq, uint256[5] memory pub) = _rqPre(pool, alice,
            _u(".native.deposits[0].value"), _u(".native.deposits[0].label"),
            _u(".native.deposits[0].nullifier"), _u(".native.deposits[0].secret"));
        vm.prank(alice);
        pool.ragequit(rq, pub);
        address bob = _addr("bob");
        (rq, pub) = _rqPre(pool, bob, _u(".native.deposits[1].value"), _u(".native.deposits[1].label"),
            _u(".native.deposits[1].nullifier"), _u(".native.deposits[1].secret"));
        vm.prank(bob);
        pool.ragequit(rq, pub);
        assertEq(pool.totalNoteValue(), 0, "every note exited");
        assertEq(address(pool).balance, pool.accruedFees(), "only fees remain");
        pool.flushFees();
        assertEq(address(pool).balance, 0);
    }

    // ================================================================== RT-12 verifier input validation
    function test_RT12_nonCanonicalProofCoordinatesRejected() public {
        _depositAll(pool, true);
        WFix memory f = _w(".native.withdrawals.full");
        f.proof[1] = f.proof[1] + BN254_Q; // A.y // same point mod q, non-canonical encoding
        _expectRevertCapped(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        f.proof[4] = f.proof[4] + BN254_Q; // C.x
        _expectRevertCapped(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        f.proof[3] = f.proof[3] + BN254_Q; // B.y
        _expectRevertCapped(f, PrivacyPoolBase.InvalidProof.selector);
        // every public signal >= r is rejected, including the context
        for (uint256 i = 0; i < 6; i++) {
            f = _w(".native.withdrawals.full");
            f.pub[i] = f.pub[i] + BN254_R;
            vm.prank(f.w.processor);
            vm.expectRevert(); // ContextMismatch / UnknownStateRoot / UnknownAspRoot / InvalidValue / InvalidProof
            pool.withdraw(f.w, f.proof, _pub6(f));
        }
    }
}

/// PQ-SA pool red-team tests (TEST-ONLY mock PQ verifier, not ML-DSA).
contract RedTeamQuantumAuthTest is PrivacyTestBase {
    uint256 internal constant BN254_R =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    QuantumAuthPrivacyPool internal pool;
    TestOnlyMockPQVerifier internal pq;
    IWithdrawPQVerifier internal zk;

    function setUp() public {
        _baseSetUp();
        pq = new TestOnlyMockPQVerifier();
        zk = IWithdrawPQVerifier(address(new WithdrawPQVerifier()));
        pool = _deployPq(_addr("poolPq"));
    }

    function _deployPq(address at) internal returns (QuantumAuthPrivacyPool p) {
        deployCodeTo(
            "QuantumAuthPrivacyPool.sol:QuantumAuthPrivacyPool",
            abi.encode(address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, zk, IPoolPQVerifier(address(pq)), address(0)),
            at
        );
        p = QuantumAuthPrivacyPool(at);
        for (uint256 i = 0; i < 2; i++) {
            string memory k = string.concat(".pq.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(k, ".depositor"));
            uint256 amount = _u(string.concat(k, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            p.deposit{value: amount}(address(0), amount, _u(string.concat(k, ".precommitment")));
        }
        vm.prank(postman);
        p.setAspRoot(_u(".pq.aspRoot"), 0);
    }

    function test_RT13_pqFieldConstantAndAuthKeyHashModR() public view {
        assertEq(pool.SNARK_SCALAR_FIELD(), BN254_R);
        bytes memory pk = vm.parseJsonBytes(fx, ".pq.withdrawals.partial.authPk");
        assertEq(pool.authKeyHashOf(pk), uint256(keccak256(pk)) % BN254_R);
    }

    /// The ML-DSA message binds the pool address: a signature produced for one pool does not verify on another.
    function test_RT13_pqSignatureBoundToPoolAndStatement() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = vm.parseJsonBytes(fx, ".pq.withdrawals.partial.authPk");
        QuantumAuthPrivacyPool other = _deployPq(address(0xB0B0B0));
        bytes memory sigA = pq.sign(pk, pool.withdrawAuthMessage(_pub7(f)));
        assertFalse(pq.verify(pk, other.withdrawAuthMessage(_pub7(f)), sigA));
        // same pool, different nullifier hash / recipient context -> different message
        uint256[7] memory p2 = _pub7(f);
        p2[1] = p2[1] ^ 1;
        assertFalse(pq.verify(pk, pool.withdrawAuthMessage(p2), sigA));
        p2 = _pub7(f);
        p2[5] = p2[5] ^ 1;
        assertFalse(pq.verify(pk, pool.withdrawAuthMessage(p2), sigA));
        // valid path works, then the same (proof, signature) cannot be replayed
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, sigA);
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, sigA);
    }

    /// A front-runner holding the note-independent signature + proof cannot redirect: processor is msg.sender
    /// and the context (inside the signed message) fixes recipient and fee.
    function test_RT13_pqFrontRunnerCannotReuseSignature() public {
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = vm.parseJsonBytes(fx, ".pq.withdrawals.partial.authPk");
        bytes memory sig = pq.sign(pk, pool.withdrawAuthMessage(_pub7(f)));
        address thief = makeAddr("thief");
        vm.prank(thief);
        vm.expectRevert(PrivacyPoolBase.NotProcessor.selector);
        pool.withdraw(f.w, f.proof, _pub7(f), pk, sig);
        f.w.processor = thief;
        f.w.recipient = thief;
        uint256[7] memory p = _pub7(f);
        p[5] = pool.computeContext(f.w);
        // re-signing needs the ML-DSA secret key; with the old signature the PQ check fails
        vm.prank(thief);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        pool.withdraw(f.w, f.proof, p, pk, sig);
    }

    /// The ragequit authorization is bound to the depositor, value, label and nullifier hash; a signature for the
    /// deposit note cannot be reused after the exit, nor for a different value.
    function test_RT13_pqRagequitSignatureNotReusable() public {
        address alice = _addr("alice");
        uint256 v = _u(".pq.deposits[0].value");
        uint256 label = _u(".pq.deposits[0].label");
        uint256 n = _u(".pq.deposits[0].nullifier");
        uint256 s = _u(".pq.deposits[0].secret");
        bytes memory pk = vm.parseJsonBytes(fx, ".pq.deposits[0].authPk");
        bytes memory sig = pq.sign(pk, pool.ragequitAuthMessage(v, label, _u(".pq.deposits[0].nullifierHash"), alice));
        vm.startPrank(alice);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        pool.ragequit(v - 1, label, n, s, pk, sig);
        pool.ragequit(v, label, n, s, pk, sig);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(v, label, n, s, pk, sig);
        vm.stopPrank();
    }
}
