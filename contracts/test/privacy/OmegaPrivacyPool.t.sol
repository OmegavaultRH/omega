// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {PrivacyTestBase} from "./PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {IWithdrawVerifier} from "../../src/privacy/interfaces/IPoseidon.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {MockERC20, FeeOnTransferToken, ReentrantToken, ReentrantRecipient} from "./PrivacyMocks.sol";

contract OmegaPrivacyPoolTest is PrivacyTestBase {
    OmegaPrivacyPool internal pool;
    WithdrawVerifier internal verifier;
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    function setUp() public {
        _baseSetUp();
        verifier = new WithdrawVerifier();
        pool = _deployPool(_addr("poolNative"), address(0), IWithdrawVerifier(address(verifier)));
    }

    // ------------------------------------------------------------------ helpers
    function _dep(string memory pre, uint256 i) internal view returns (address who, uint256 amount, uint256 precommitment) {
        string memory p = string.concat(pre, ".deposits[", vm.toString(i), "]");
        who = vm.parseJsonAddress(fx, string.concat(p, ".depositor"));
        amount = _u(string.concat(p, ".amount"));
        precommitment = _u(string.concat(p, ".precommitment"));
    }

    function _depositAllNative() internal {
        for (uint256 i = 0; i < 3; i++) {
            (address who, uint256 amount, uint256 pre) = _dep(".native", i);
            vm.deal(who, amount);
            vm.prank(who);
            uint256 c = pool.deposit{value: amount}(address(0), amount, pre);
            assertEq(c, _u(string.concat(".native.deposits[", vm.toString(i), "].commitment")), "commitment != circomlibjs");
        }
        vm.prank(postman);
        pool.setAspRoot(_u(".native.aspRoot"), bytes32("asp-v0"));
    }

    function _withdraw(WFix memory f) internal {
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
    }

    function _expectWithdrawRevert(WFix memory f, bytes4 sel) internal {
        vm.prank(f.w.processor);
        vm.expectRevert(sel);
        pool.withdraw(f.w, f.proof, _pub6(f));
    }

    function _assertSolvent() internal view {
        assertGe(address(pool).balance, pool.totalNoteValue() + pool.accruedFees(), "insolvent");
    }

    // ------------------------------------------------------------------ deposits & tree
    function test_deposit_commitmentsLabelsAndRootMatchCircuitSide() public {
        _depositAllNative();
        assertEq(pool.SCOPE(), _u(".native.scope"));
        assertEq(pool.currentRoot(), _u(".native.rootAfterDeposits"), "on-chain Poseidon tree != JS tree");
        for (uint256 i = 0; i < 3; i++) {
            uint256 label = _u(string.concat(".native.deposits[", vm.toString(i), "].label"));
            (address who,,) = _dep(".native", i);
            assertEq(pool.depositors(label), who);
        }
        // 1 + 2 + 0.5 ether minus 0.5 % vetting fee
        assertEq(pool.accruedFees(), 0.0175 ether);
        assertEq(pool.totalNoteValue(), 3.5 ether - 0.0175 ether);
        assertEq(pool.zeros(20), _u(".zeros[20]"));
        _assertSolvent();
    }

    function test_deposit_revertsOnReusedPrecommitment() public {
        (address who, uint256 amount, uint256 pre) = _dep(".native", 0);
        vm.deal(who, 2 * amount);
        vm.startPrank(who);
        pool.deposit{value: amount}(address(0), amount, pre);
        vm.expectRevert(PrivacyPoolBase.PrecommitmentReused.selector);
        pool.deposit{value: amount}(address(0), amount, pre);
        vm.stopPrank();
    }

    function test_deposit_revertsOnBadInputs() public {
        address u = makeAddr("u");
        vm.deal(u, 10 ether);
        vm.startPrank(u);
        vm.expectRevert(PrivacyPoolBase.WrongAsset.selector);
        pool.deposit{value: 1 ether}(address(0xbeef), 1 ether, 7);
        vm.expectRevert(PrivacyPoolBase.InvalidValue.selector);
        pool.deposit{value: 0.5 ether}(address(0), 1 ether, 7);
        vm.expectRevert(PrivacyPoolBase.InvalidValue.selector);
        pool.deposit{value: 0}(address(0), 0, 7);
        vm.expectRevert(PrivacyPoolBase.InvalidPrecommitment.selector);
        pool.deposit{value: 1 ether}(address(0), 1 ether, R);
        vm.expectRevert(PrivacyPoolBase.InvalidPrecommitment.selector);
        pool.deposit{value: 1 ether}(address(0), 1 ether, 0);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ valid withdrawals (real proofs)
    function test_withdraw_full_viaRelayer() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        uint256 value = _u(".native.withdrawals.full.withdrawnValue");
        uint256 g = gasleft();
        _withdraw(f);
        console2.log("gas: withdraw (proof verify + 20-level insert + 2 transfers)", g - gasleft());
        assertEq(f.w.recipient.balance, value - f.w.relayFee);
        assertEq(f.w.feeRecipient.balance, f.w.relayFee);
        assertTrue(pool.spentNullifiers(f.pub[1]));
        assertTrue(pool.knownCommitments(f.pub[0]));
        _assertSolvent();
    }

    function test_withdraw_partialThenSpendChangeNote() public {
        _depositAllNative();
        _withdraw(_w(".native.withdrawals.full"));
        WFix memory p = _w(".native.withdrawals.partial");
        _withdraw(p);
        assertEq(p.w.recipient.balance, 0.4 ether);
        assertEq(pool.currentRoot(), _u(".native.rootAfterTwoWithdrawals"));
        uint256 before = pool.totalNoteValue();
        WFix memory c = _w(".native.withdrawals.change");
        _withdraw(c);
        uint256 changeValue = _u(".native.withdrawals.partial.changeValue");
        assertEq(changeValue, 0.995 ether - 0.4 ether);
        assertEq(c.w.recipient.balance, changeValue);
        assertEq(pool.totalNoteValue(), before - changeValue);
        // only carol's 0.4975 ether note is left unspent
        assertEq(pool.totalNoteValue(), 0.4975 ether);
        _assertSolvent();
    }

    // ------------------------------------------------------------------ circuit revision 1
    /// A full withdrawal with skipChange = 1 has newCommitment 0: no leaf, no new root, event leafIndex NO_LEAF.
    function test_withdraw_fullNoChange_insertsNoLeaf() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.fullNoChange");
        assertEq(f.pub[0], 0, "skipChange proof outputs change commitment 0");
        uint32 leaves = pool.nextLeafIndex();
        uint256 root = pool.currentRoot();
        uint64 count = pool.rootCount();
        vm.expectEmit(address(pool));
        emit PrivacyPoolBase.Withdrawn(
            f.w.processor, f.w.recipient, f.pub[2], f.w.relayFee, f.pub[1], 0, pool.NO_LEAF(), root
        );
        uint256 g = gasleft();
        _withdraw(f);
        console2.log("gas: full withdraw without change note (no insert)", g - gasleft());
        assertEq(pool.nextLeafIndex(), leaves);
        assertEq(pool.currentRoot(), root);
        assertEq(pool.rootCount(), count);
        assertFalse(pool.knownCommitments(0));
        assertEq(f.w.recipient.balance, f.pub[2] - f.w.relayFee);
        assertEq(f.w.feeRecipient.balance, f.w.relayFee);
        assertEq(pool.totalNoteValue(), 3.5 ether - 0.0175 ether - f.pub[2]);
        _assertSolvent();
        // the spent note cannot be withdrawn again, nor ragequit
        _expectWithdrawRevert(f, PrivacyPoolBase.NullifierSpent.selector);
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.carol");
        vm.prank(_addr("carol"));
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(rq, rqPub);
    }

    /// Claiming "no change" (newCommitment = 0) for a proof that committed a change note breaks the proof.
    function test_revert_zeroChangeClaimOnPartialProof() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.partial");
        f.pub[0] = 0;
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full"); // full withdrawal that kept a zero-value change note
        f.pub[0] = 0;
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    function test_deposit_belowMinimumRejected() public {
        address u = makeAddr("small");
        vm.deal(u, 1 ether);
        vm.startPrank(u);
        vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        pool.deposit{value: 1}(address(0), 1, 7);
        vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        pool.deposit{value: MIN_DEPOSIT - 1}(address(0), MIN_DEPOSIT - 1, 7);
        pool.deposit{value: MIN_DEPOSIT}(address(0), MIN_DEPOSIT, 7);
        vm.stopPrank();
        assertEq(pool.MIN_DEPOSIT(), MIN_DEPOSIT);
    }

    function testFuzz_deposit_minimumEnforced(uint256 value) public {
        value = bound(value, 1, 10 ether);
        address u = makeAddr("fuzz");
        vm.deal(u, value);
        vm.prank(u);
        if (value < MIN_DEPOSIT) vm.expectRevert(PrivacyPoolBase.BelowMinimumDeposit.selector);
        pool.deposit{value: value}(address(0), value, 7);
    }

    /// Red team RT-03 defence in depth: ragequit rejects value > MAX_VALUE before hashing.
    function test_revert_ragequitValueAboveMax() public {
        _depositAllNative();
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.carol");
        rqPub[2] = rqPub[2] + R; // PLONK: refused as a non-field public signal first
        vm.prank(_addr("carol"));
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(rq, rqPub);
        (rq, rqPub) = _rqFix(".native.ragequits.carol");
        rqPub[2] = pool.MAX_VALUE() + 1; // in the field, above the 128-bit value bound
        vm.prank(_addr("carol"));
        vm.expectRevert(PrivacyPoolBase.InvalidValue.selector);
        pool.ragequit(rq, rqPub);
    }

    // ------------------------------------------------------------------ double spend / nullifier reuse
    function test_revert_doubleSpend() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        _withdraw(f);
        _expectWithdrawRevert(f, PrivacyPoolBase.NullifierSpent.selector);
    }

    function test_revert_nullifierReuse_ragequitAfterWithdraw() public {
        _depositAllNative();
        _withdraw(_w(".native.withdrawals.partial")); // spends alice's deposit note
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.alice");
        vm.prank(_addr("alice"));
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(rq, rqPub);
    }

    function test_revert_nullifierReuse_withdrawAfterRagequit() public {
        _depositAllNative();
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.bob");
        vm.prank(_addr("bob"));
        pool.ragequit(rq, rqPub);
        _expectWithdrawRevert(_w(".native.withdrawals.full"), PrivacyPoolBase.NullifierSpent.selector);
    }

    // ------------------------------------------------------------------ roots
    function test_revert_unknownStateRoot() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.pub[3] = uint256(keccak256("not a root")) % R;
        _expectWithdrawRevert(f, PrivacyPoolBase.UnknownStateRoot.selector);
    }

    function test_revert_stateRootExpiredAfterHistoryWindow() public {
        _depositAllNative();
        uint256 root = _w(".native.withdrawals.full").pub[3];
        uint256 n = pool.ROOT_HISTORY_SIZE();
        address u = makeAddr("filler");
        vm.deal(u, 100 ether);
        vm.startPrank(u);
        for (uint256 i = 1; i < n; i++) pool.deposit{value: 0.01 ether}(address(0), 0.01 ether, 1000 + i);
        assertTrue(pool.isKnownRoot(root), "still inside the window after ROOT_HISTORY_SIZE - 1 inserts");
        pool.deposit{value: 0.01 ether}(address(0), 0.01 ether, 1000 + n);
        vm.stopPrank();
        assertFalse(pool.isKnownRoot(root));
        assertTrue(pool.isKnownRoot(pool.currentRoot()));
        assertFalse(pool.isKnownRoot(0));
        _expectWithdrawRevert(_w(".native.withdrawals.full"), PrivacyPoolBase.UnknownStateRoot.selector);
    }

    function test_revert_aspRootRotatedOrMissing() public {
        // no ASP root published yet
        for (uint256 i = 0; i < 3; i++) {
            (address who, uint256 amount, uint256 pre) = _dep(".native", i);
            vm.deal(who, amount);
            vm.prank(who);
            pool.deposit{value: amount}(address(0), amount, pre);
        }
        WFix memory f = _w(".native.withdrawals.full");
        _expectWithdrawRevert(f, PrivacyPoolBase.UnknownAspRoot.selector);
        // ASP publishes a set that no longer includes this proof's root
        vm.prank(postman);
        pool.setAspRoot(12345, bytes32(0));
        _expectWithdrawRevert(f, PrivacyPoolBase.UnknownAspRoot.selector);
        // forging the ASP root in public signals breaks the proof
        f.pub[4] = 12345;
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    function test_revert_onlyPostmanSetsAspRoot() public {
        vm.expectRevert(PrivacyPoolBase.NotPostman.selector);
        pool.setAspRoot(1, bytes32(0));
        vm.startPrank(postman);
        vm.expectRevert(PrivacyPoolBase.InvalidRoot.selector);
        pool.setAspRoot(0, bytes32(0));
        vm.expectRevert(PrivacyPoolBase.InvalidRoot.selector);
        pool.setAspRoot(R, bytes32(0));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ context binding
    function test_revert_wrongRecipient() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.w.recipient = makeAddr("thief");
        _expectWithdrawRevert(f, PrivacyPoolBase.ContextMismatch.selector);
    }

    function test_revert_wrongFeeRecipient() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.w.feeRecipient = makeAddr("otherRelayer");
        _expectWithdrawRevert(f, PrivacyPoolBase.ContextMismatch.selector);
    }

    function test_revert_wrongRelayFee() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.w.relayFee += 1;
        _expectWithdrawRevert(f, PrivacyPoolBase.ContextMismatch.selector);
    }

    function test_revert_wrongProcessor() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        // a front-runner submitting the relayer's transaction
        vm.prank(makeAddr("frontrunner"));
        vm.expectRevert(PrivacyPoolBase.NotProcessor.selector);
        pool.withdraw(f.w, f.proof, _pub6(f));
        // a front-runner rewriting processor to itself
        f.w.processor = makeAddr("frontrunner");
        _expectWithdrawRevert(f, PrivacyPoolBase.ContextMismatch.selector);
    }

    function test_revert_contextRecomputedForForgedWithdrawalFailsProof() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.w.recipient = makeAddr("thief");
        f.pub[5] = pool.computeContext(f.w); // attacker supplies the "right" context for its own params
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    function test_revert_crossChainReplay() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        vm.chainId(4663);
        _expectWithdrawRevert(f, PrivacyPoolBase.ContextMismatch.selector);
        f.pub[5] = pool.computeContext(f.w);
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    // ------------------------------------------------------------------ malformed proofs / statements
    function test_revert_malformedProof() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.proof[0] = f.proof[0] ^ 1; // A no longer on the curve
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        (f.proof[4], f.proof[5]) = (uint256(1), uint256(2)); // C = generator: valid G1 point, wrong proof
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        f.proof[18] = addmod(f.proof[18], 1, pool.SNARK_SCALAR_FIELD()); // eval_a changed
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        (f.proof[0], f.proof[1], f.proof[2], f.proof[3]) = (f.proof[2], f.proof[3], f.proof[0], f.proof[1]); // A <-> B
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        f.proof[23] = f.proof[23] + pool.SNARK_SCALAR_FIELD(); // eval_zw + r: non-canonical
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    /// PLONK: the snarkjs verifier does not range-check public signals; the pool refuses any signal >= r.
    function test_revert_publicSignalNotInField() public {
        _depositAllNative();
        uint256 r = pool.SNARK_SCALAR_FIELD();
        for (uint256 i = 0; i < 6; ++i) {
            WFix memory f = _w(".native.withdrawals.full");
            f.pub[i] = f.pub[i] + r;
            _expectWithdrawRevert(f, PrivacyPoolBase.InvalidPublicSignal.selector);
        }
    }

    function test_revert_inflatedWithdrawnValue() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.partial");
        f.pub[2] = f.pub[2] + 1 ether;
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    function test_revert_tamperedNullifierOrChangeCommitment() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.pub[1] = f.pub[1] + 1;
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
        f = _w(".native.withdrawals.full");
        f.pub[0] = f.pub[0] + 1;
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidProof.selector);
    }

    function test_revert_nonCanonicalPublicSignal() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.pub[0] = f.pub[0] + R; // same value mod r; the pool refuses non-canonical encodings (PLONK verifier does not)
        _expectWithdrawRevert(f, PrivacyPoolBase.InvalidPublicSignal.selector);
    }

    function test_revert_changeCommitmentCollision() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.full");
        f.pub[0] = _u(".native.deposits[0].commitment"); // claim an existing leaf as change note
        _expectWithdrawRevert(f, PrivacyPoolBase.CommitmentCollision.selector);
    }

    // ------------------------------------------------------------------ ragequit
    function test_ragequit_depositorExitsWithoutAsp() public {
        for (uint256 i = 0; i < 3; i++) {
            (address who, uint256 amount, uint256 pre) = _dep(".native", i);
            vm.deal(who, amount);
            vm.prank(who);
            pool.deposit{value: amount}(address(0), amount, pre);
        }
        address carol = _addr("carol");
        uint256 v = _u(".native.deposits[2].value");
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.carol");
        assertEq(rqPub[2], v);
        assertEq(rqPub[0], _u(".native.deposits[2].commitment"));
        assertEq(rqPub[1], _u(".native.deposits[2].nullifierHash"));
        uint256 g = gasleft();
        vm.prank(carol);
        pool.ragequit(rq, rqPub);
        console2.log("gas: ragequit", g - gasleft());
        assertEq(carol.balance, v);
        assertTrue(pool.spentNullifiers(_u(".native.deposits[2].nullifierHash")));
        _assertSolvent();
    }

    function test_ragequit_changeNoteByOriginalDepositor() public {
        _depositAllNative();
        _withdraw(_w(".native.withdrawals.partial"));
        address alice = _addr("alice");
        uint256 v = _u(".native.withdrawals.partial.changeValue");
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.aliceChange");
        assertEq(rqPub[2], v);
        assertEq(rqPub[3], _u(".native.deposits[0].label"));
        vm.prank(alice);
        pool.ragequit(rq, rqPub);
        assertEq(alice.balance, v);
        _assertSolvent();
    }

    function test_revert_ragequitNotDepositor() public {
        _depositAllNative();
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rqFix(".native.ragequits.carol");
        vm.prank(_addr("bob"));
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        pool.ragequit(rq, rqPub);
    }

    /// Circuit revision 2: every public signal is bound by the proof. An inflated value, another known leaf, another
    /// nullifier hash (to keep the real one unspent) or another context all fail.
    function test_revert_ragequitWrongPreimageOrInflatedValue() public {
        _depositAllNative();
        _withdraw(_w(".native.withdrawals.partial")); // inserts alice's change note: another known leaf
        address carol = _addr("carol");
        vm.startPrank(carol);
        (uint256[24] memory rq, uint256[5] memory pub) = _rqFix(".native.ragequits.carol");
        pub[2] += 1; // inflated value, same commitment
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        pool.ragequit(rq, pub);
        (rq, pub) = _rqFix(".native.ragequits.carol");
        pub[0] += 1; // a commitment that is not a leaf
        vm.expectRevert(PrivacyPoolBase.UnknownCommitment.selector);
        pool.ragequit(rq, pub);
        (rq, pub) = _rqFix(".native.ragequits.carol");
        pub[0] = _u(".native.deposits[1].commitment"); // another, known leaf
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        pool.ragequit(rq, pub);
        (rq, pub) = _rqFix(".native.ragequits.carol");
        pub[1] = 12345; // another nullifier hash
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        pool.ragequit(rq, pub);
        (rq, pub) = _rqFix(".native.ragequits.carol");
        rq[0] = rq[0] ^ 1; // corrupted proof point
        vm.expectRevert();
        pool.ragequit(rq, pub);
        vm.stopPrank();
        // nothing was spent
        assertFalse(pool.spentNullifiers(_u(".native.deposits[2].nullifierHash")));
        (rq, pub) = _rqFix(".native.ragequits.carol");
        vm.prank(carol);
        pool.ragequit(rq, pub);
        assertEq(carol.balance, _u(".native.deposits[2].value"));
    }

    // ------------------------------------------------------------------ fees
    function test_fees_aggregateFlushCarriesNoNoteData() public {
        _depositAllNative();
        uint256 fees = pool.accruedFees();
        vm.prank(makeAddr("anyone"));
        pool.flushFees();
        assertEq(sink.calls(), 1);
        assertEq(sink.lastAsset(), address(0));
        assertEq(sink.lastAmount(), fees);
        assertEq(sink.totalNative(), fees);
        assertEq(pool.accruedFees(), 0);
        vm.expectRevert(PrivacyPoolBase.NothingToFlush.selector);
        pool.flushFees();
        _assertSolvent();
    }

    function test_constructor_rejectsUnsafeConfig() public {
        IWithdrawVerifier v = IWithdrawVerifier(address(verifier));
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(address(0), 101, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, v, rqVerifier, address(0)); // fee > 1 %
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(address(0), 50, IFeeSink(address(0)), postman, MIN_DEPOSIT, h1, h2, h3, v, rqVerifier, address(0)); // fee without sink
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(address(0), 50, IFeeSink(address(sink)), address(0), MIN_DEPOSIT, h1, h2, h3, v, rqVerifier, address(0));
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(makeAddr("eoaToken"), 50, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, v, rqVerifier, address(0));
        // Revision 1: the minimum deposit must be non-zero and fit the circuit's 128-bit value range
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(address(0), 50, IFeeSink(address(sink)), postman, 0, h1, h2, h3, v, rqVerifier, address(0));
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(address(0), 50, IFeeSink(address(sink)), postman, uint256(type(uint128).max) + 1, h1, h2, h3, v, rqVerifier, address(0));
    }

    // ------------------------------------------------------------------ measurements
    function test_gas_breakdown() public {
        (address who, uint256 amount, uint256 pre) = _dep(".native", 0);
        vm.deal(who, amount);
        vm.prank(who);
        uint256 g = gasleft();
        pool.deposit{value: amount}(address(0), amount, pre);
        console2.log("gas: first deposit (cold storage, 20-level Poseidon insert)", g - gasleft());
        _depositAllNativeFrom(1);
        WFix memory f = _w(".native.withdrawals.full");
        uint256[6] memory pub = _pub6(f);
        g = gasleft();
        bool ok = verifier.verifyProof(f.proof, pub);
        console2.log("gas: PLONK verifyProof only (6 public signals)", g - gasleft());
        assertTrue(ok);
        g = gasleft();
        h2.poseidon([uint256(1), uint256(2)]);
        console2.log("gas: one Poseidon(2) call (circomlibjs contract)", g - gasleft());
        g = gasleft();
        h3.poseidon([uint256(1), uint256(2), uint256(3)]);
        console2.log("gas: one Poseidon(3) call (circomlibjs contract)", g - gasleft());
        console2.log("calldata bytes: withdraw(native)", abi.encodeCall(OmegaPrivacyPool.withdraw, (f.w, f.proof, pub)).length);
    }

    function _depositAllNativeFrom(uint256 start) internal {
        for (uint256 i = start; i < 3; i++) {
            (address who, uint256 amount, uint256 pre) = _dep(".native", i);
            vm.deal(who, amount);
            vm.prank(who);
            uint256 g = gasleft();
            pool.deposit{value: amount}(address(0), amount, pre);
            console2.log("gas: subsequent deposit", g - gasleft());
        }
    }

    // ------------------------------------------------------------------ reentrancy
    function test_reentrantNativeRecipientCannotReenter() public {
        _depositAllNative();
        WFix memory f = _w(".native.withdrawals.reentrant");
        deployCodeTo("PrivacyMocks.sol:ReentrantRecipient", f.w.recipient);
        ReentrantRecipient att = ReentrantRecipient(payable(f.w.recipient));
        // on receive, try to replay the same withdrawal and to ragequit someone else's note
        att.arm(address(pool), abi.encodeCall(OmegaPrivacyPool.withdraw, (f.w, f.proof, _pub6(f))));
        _withdraw(f);
        assertTrue(att.attempted());
        assertFalse(att.reentered());
        assertEq(bytes4(att.lastRevert()), PrivacyPoolBase.Reentrancy.selector);
        assertEq(f.w.recipient.balance, _u(".native.withdrawals.reentrant.withdrawnValue"));
        _assertSolvent();
    }
}

/// ERC-20 pool: real proof against a token at a fixed address, plus token-policy tests.
contract OmegaPrivacyPoolERC20Test is PrivacyTestBase {
    OmegaPrivacyPool internal pool;
    MockERC20 internal token;
    WithdrawVerifier internal verifier;

    function setUp() public {
        _baseSetUp();
        verifier = new WithdrawVerifier();
        deployCodeTo("PrivacyMocks.sol:MockERC20", _addr("token"));
        token = MockERC20(_addr("token"));
        pool = _deployPool(_addr("poolErc20"), address(token), IWithdrawVerifier(address(verifier)));
    }

    function test_erc20_depositAndPartialWithdraw() public {
        address alice = _addr("alice");
        uint256 amount = _u(".erc20.deposits[0].amount");
        token.mint(alice, amount);
        vm.startPrank(alice);
        token.approve(address(pool), amount);
        uint256 c = pool.deposit(address(token), amount, _u(".erc20.deposits[0].precommitment"));
        vm.stopPrank();
        assertEq(c, _u(".erc20.deposits[0].commitment"));
        vm.prank(postman);
        pool.setAspRoot(_u(".erc20.aspRoot"), 0);

        WFix memory f = _w(".erc20.withdrawals.partial");
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
        assertEq(token.balanceOf(f.w.recipient), 299 ether);
        assertEq(token.balanceOf(f.w.feeRecipient), 1 ether);
        assertEq(pool.totalNoteValue(), 995 ether - 300 ether);
        assertEq(token.balanceOf(address(pool)), pool.totalNoteValue() + pool.accruedFees());

        pool.flushFees();
        assertEq(token.balanceOf(address(sink)), 5 ether);
        assertEq(sink.lastAsset(), address(token));
    }

    function test_erc20_rejectsNativeValue() public {
        vm.deal(address(this), 1 ether);
        vm.expectRevert(PrivacyPoolBase.UnexpectedNativeValue.selector);
        pool.deposit{value: 1}(address(token), 1 ether, 5);
    }

    function test_erc20_feeOnTransferRejected() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        OmegaPrivacyPool p = new OmegaPrivacyPool(
            address(fot), 50, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, IWithdrawVerifier(address(verifier)),
            rqPreimage, address(0)
        );
        fot.mint(address(this), 100 ether);
        fot.approve(address(p), type(uint256).max);
        vm.expectRevert(PrivacyPoolBase.FeeOnTransferNotSupported.selector);
        p.deposit(address(fot), 100 ether, 5);
        assertEq(p.totalNoteValue(), 0);
    }

    function test_erc20_reentrantTokenBlockedOnDeposit() public {
        ReentrantToken rt = new ReentrantToken();
        OmegaPrivacyPool p = new OmegaPrivacyPool(
            address(rt), 50, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, IWithdrawVerifier(address(verifier)),
            rqPreimage, address(0)
        );
        rt.mint(address(this), 10 ether);
        rt.approve(address(p), type(uint256).max);
        rt.arm(address(p), abi.encodeCall(PrivacyPoolBase.deposit, (address(rt), 1 ether, 99)));
        p.deposit(address(rt), 1 ether, 5);
        assertTrue(rt.attempted());
        assertFalse(rt.reentered());
        assertEq(bytes4(rt.lastRevert()), PrivacyPoolBase.Reentrancy.selector);
        assertEq(p.nextLeafIndex(), 1);
    }

    function test_erc20_reentrantTokenBlockedOnRagequitAndFlush() public {
        ReentrantToken rt = new ReentrantToken();
        OmegaPrivacyPool p = new OmegaPrivacyPool(
            address(rt), 50, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, IWithdrawVerifier(address(verifier)),
            rqPreimage, address(0)
        );
        rt.mint(address(this), 10 ether);
        rt.approve(address(p), type(uint256).max);
        uint256 n = 11;
        uint256 s = 22;
        uint256 pre = h2.poseidon([n, s]);
        p.deposit(address(rt), 1 ether, pre);
        uint256 label = uint256(keccak256(abi.encodePacked(p.SCOPE(), uint256(1)))) % p.SNARK_SCALAR_FIELD();
        // during the ragequit payout the token tries to flush fees and ragequit again
        (uint256[24] memory rq, uint256[5] memory rqPub) =
            _rqPre(p, address(this), 0.995 ether, label, n, s);
        rt.arm(address(p), abi.encodeCall(OmegaPrivacyPool.ragequit, (rq, rqPub)));
        p.ragequit(rq, rqPub);
        assertFalse(rt.reentered());
        assertEq(bytes4(rt.lastRevert()), PrivacyPoolBase.Reentrancy.selector);
        assertEq(p.totalNoteValue(), 0);
        assertEq(rt.balanceOf(address(p)), p.accruedFees());
    }
}
